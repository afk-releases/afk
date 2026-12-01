import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/**
 * Peers' messages kept for a reader's next turn (AFK-7385). A `SendMessage`
 * to a product's standing role, or to an exploration, that isn't mid-turn
 * is saved for the role on the product or for that exploration, rather than
 * waking it, and whichever of its sessions next takes a turn claims it and
 * hears it first. A send a role or an exploration makes is kept too, a day
 * or two, so a message back to it from the session it wrote to reads as a
 * reply, which reaches it as before.
 */
export interface SavedPeerMessage {
  id: string;
  /** The sender's name, as its peers see it. */
  sender: string;
  /** Who it waits for: `role:<product>:<job>` or `explore:<session id>`. */
  reader: string;
  text: string;
  createdAt: string;
  toldAt: string | null;
  toldSession: string | null;
}

interface Row {
  id: string;
  sender: string;
  reader: string;
  text: string;
  created_at: string | Date;
  told_at: string | Date | null;
  told_session: string | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());

const messageOf = (r: Row): SavedPeerMessage => ({
  id: r.id,
  sender: r.sender,
  reader: r.reader,
  text: r.text,
  createdAt: iso(r.created_at)!,
  toldAt: iso(r.told_at),
  toldSession: r.told_session,
});

/** How long a row nobody waits on is kept: a send, or a saved message already heard, twice the day a send makes a reply for. */
const KEPT_MS = 48 * 60 * 60_000;

export function makePeerMessages(db: PgDb) {
  const insertStmt = db.prepare(
    "INSERT INTO peer_messages (id, sender, sender_reader, to_name, reader, text) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const pruneStmt = db.prepare("DELETE FROM peer_messages WHERE created_at < ? AND (reader IS NULL OR told_at IS NOT NULL)");
  const repliedStmt = db.prepare(
    "SELECT 1 AS hit FROM peer_messages WHERE sender_reader = ? AND to_name = ? AND created_at > ? LIMIT 1",
  );
  // Claimed in one statement, so two sessions of a role starting turns at once never both hear one.
  const claimStmt = db.prepare(
    `WITH claimed AS (
       UPDATE peer_messages SET told_at = statement_timestamp(), told_session = ?
        WHERE reader = ? AND told_at IS NULL
        RETURNING id, sender, reader, text, created_at, told_at, told_session, seq
     )
     SELECT id, sender, reader, text, created_at, told_at, told_session FROM claimed ORDER BY created_at, seq`,
  );
  const unclaimStmt = db.prepare(
    "UPDATE peer_messages SET told_at = NULL, told_session = NULL WHERE id = ? AND told_at = ?::timestamptz",
  );
  const untoldStmt = db.prepare(
    "SELECT id, sender, reader, text, created_at, told_at, told_session FROM peer_messages WHERE reader = ? AND told_at IS NULL ORDER BY created_at, seq",
  );

  /**
   * Record a send: saved for `reader` where it is given, and kept as the
   * sender's own where `senderReader` is. Rows nobody waits on any more are
   * dropped on the way.
   */
  async function recordPeerSend(m: {
    sender: string;
    senderReader: string | null;
    to: string;
    reader: string | null;
    text: string;
    now?: Date;
  }): Promise<string> {
    const id = randomUUID();
    await pruneStmt.run(new Date((m.now ?? new Date()).getTime() - KEPT_MS).toISOString());
    await insertStmt.run(id, m.sender, m.senderReader, m.to, m.reader, m.reader ? m.text : "");
    return id;
  }

  /** Whether `reader` sent `to` a message since `since`: a message back from `to` is then a reply. */
  async function sentSince(reader: string, to: string, since: string): Promise<boolean> {
    return !!(await repliedStmt.get(reader, to, since));
  }

  /** Claim every message saved for `reader` and not yet heard, for `sessionId`'s turn: oldest first. */
  async function claimSavedPeerMessages(reader: string, sessionId: string): Promise<SavedPeerMessage[]> {
    return ((await claimStmt.all(sessionId, reader)) as Row[]).map(messageOf);
  }

  /** Undo a claim where it still reads `toldAt`: the turn that took it never heard it. How many went back. */
  async function unclaimSavedPeerMessage(id: string, toldAt: string): Promise<number> {
    return (await unclaimStmt.run(id, toldAt)).changes;
  }

  /** The messages saved for `reader` and not yet heard, oldest first. */
  async function savedPeerMessagesFor(reader: string): Promise<SavedPeerMessage[]> {
    return ((await untoldStmt.all(reader)) as Row[]).map(messageOf);
  }

  return { recordPeerSend, sentSince, claimSavedPeerMessages, unclaimSavedPeerMessage, savedPeerMessagesFor };
}
