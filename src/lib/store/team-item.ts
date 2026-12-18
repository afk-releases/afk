import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { lockTeamIn } from "./team-lock";
import type { Actor } from "../domain/jobs";
import type { AnswerFullness, AnswerHow, AnswerSource, ConversationHow, RequestAnswer, RequestEvents, RequestRaise } from "../domain/requests";
import type { LinkedIssue } from "../domain/todos";
import type { StoredStall, StoredTeamIssue, StoredTeamPause, TeamConversation } from "../domain/teams";

/**
 * What the team's Inbox item keeps (AFK-14296, part C of AFK-14150's plan):
 * each raise of a request and each answer to it (`request_events`), the
 * conversations a client's teams had with its people (`team_conversations`,
 * the teams there in `conversation_teams`), and the stall lines the daily
 * check put on a team (`team_stalls`). It also reads what a team's tracker
 * holds of afk's (AFK-14305): the open linked issues on the products it runs,
 * and the Working agreements it paused there.
 */

type EventRow = {
  id: string;
  request_id: string;
  kind: "raise" | "answer";
  at: string | Date;
  how: AnswerHow;
  words: string | null;
  said_by: string | null;
  fullness: AnswerFullness | null;
  corrects: string | null;
  conversation_id: string | null;
  by_person_id: string | null;
  by_person_name: string | null;
  recorded_at: string | Date;
  source: string | AnswerSource | null;
};

type ConversationRow = {
  id: string;
  client_id: string;
  at: string | Date;
  how: ConversationHow;
  title: string | null;
  notes: string | null;
  recorded: "typed" | "filed";
  transcript_doc_id: string | null;
  reader_session_id: string | null;
  read_at: string | Date | null;
  by_person_id: string | null;
  by_person_name: string | null;
};

/** A filed conversation as its reader reads it (AFK-14297): where, when and how, the teams there, its transcript, who filed it, and whether it has been read. */
export interface FiledConversation {
  id: string;
  clientId: string;
  at: string;
  how: ConversationHow;
  title: string | null;
  transcriptDocId: string | null;
  readerSessionId: string | null;
  readAt: string | null;
  by: Actor | null;
  teams: { id: string; name: string }[];
}

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

/** Who an event or conversation names as recording it: a person, or nobody where none is kept. */
const byOf = (id: string | null, name: string | null): { id: string | null; name: string } | null => (name === null ? null : { id, name });

function raiseOf(r: EventRow): RequestRaise {
  return { id: r.id, at: iso(r.at), how: r.how as ConversationHow, by: byOf(r.by_person_id, r.by_person_name), conversationId: r.conversation_id };
}

function answerOf(r: EventRow): RequestAnswer {
  const source = typeof r.source === "string" ? (JSON.parse(r.source) as AnswerSource) : r.source;
  return { ...raiseOf(r), how: r.how, ...(source ? { source } : {}), words: r.words ?? "", saidBy: r.said_by ?? "", fullness: r.fullness ?? "part", corrects: r.corrects, recordedAt: iso(r.recorded_at) };
}

/**
 * An event to write: a raise, or an answer with its words. One read from a
 * filed conversation (AFK-14297) names it, and a raise there may carry the
 * words it was asked in and who asked. An answer a tidy found elsewhere
 * (AFK-14298) is of how `elsewhere` and names where, in no conversation.
 */
export type NewEvent = (
  | { kind: "raise"; requestId: string; at: string; how: ConversationHow; words?: string; saidBy?: string }
  | { kind: "answer"; requestId: string; at: string; how: ConversationHow; words: string; saidBy: string; fullness: AnswerFullness; corrects: string | null }
  | { kind: "answer"; requestId: string; at: string; how: "elsewhere"; source: AnswerSource; words: string; saidBy: string; fullness: AnswerFullness; corrects: null }
) & { conversationId?: string };

/** The day a time falls on, in UTC: what a conversation joins another by. */
const dayOf = (at: string): string => at.slice(0, 10);

const IDS = "(SELECT value FROM json_array_elements_text(?::json) AS value)";

export function makeTeamItem(db: PgDb) {
  const eventsOf = db.prepare(`SELECT * FROM request_events WHERE request_id IN ${IDS} ORDER BY seq`);
  // A conversation of the team that this one joins: the same how, typed into afk, on the same day.
  const sameDay = db.prepare(
    `SELECT c.id FROM team_conversations c JOIN conversation_teams t ON t.conversation_id = c.id
      WHERE t.team_id = ? AND c.how = ? AND c.recorded = 'typed' AND c.at >= ?::timestamptz AND c.at < ?::timestamptz + interval '1 day'
      ORDER BY c.at LIMIT 1`,
  );
  const lastOf = db.prepare(
    `SELECT DISTINCT ON (t.team_id) t.team_id, c.id, c.at, c.how, c.title FROM conversation_teams t JOIN team_conversations c ON c.id = t.conversation_id
      WHERE t.team_id IN ${IDS} ORDER BY t.team_id, t.at DESC`,
  );
  const conversationsOf = db.prepare(
    `SELECT c.* FROM conversation_teams t JOIN team_conversations c ON c.id = t.conversation_id WHERE t.team_id = ? ORDER BY t.at DESC LIMIT ?`,
  );
  const unreadOf = db.prepare(
    `SELECT c.id, c.at, c.how, c.title, c.reader_session_id FROM (SELECT conversation_id, at FROM conversation_teams WHERE team_id = ? ORDER BY at DESC LIMIT ?) t
      JOIN team_conversations c ON c.id = t.conversation_id WHERE c.recorded = 'filed' AND c.read_at IS NULL ORDER BY t.at DESC`,
  );
  const teamsThere = db.prepare(
    `SELECT t.conversation_id, m.id, m.name FROM conversation_teams t JOIN teams m ON m.id = t.team_id WHERE t.conversation_id IN ${IDS} ORDER BY lower(m.name)`,
  );
  const gaveOf = db.prepare(
    `SELECT e.conversation_id, e.kind, e.request_id, d.title, d.product_id, e.words, e.said_by FROM request_events e JOIN todos d ON d.id = e.request_id
      WHERE e.conversation_id IN ${IDS} ORDER BY e.seq`,
  );
  const stallsOf = db.prepare(`SELECT team_id, key, since FROM team_stalls WHERE team_id IN ${IDS} ORDER BY team_id, since, key`);
  // Each team's products, or every team's with null: live unmanaged products a team runs.
  const LIVE = `p.managed = false AND p.status <> 'archived' AND p.team_id IS NOT NULL`;
  const RUN = `${LIVE} AND (?::json IS NULL OR p.team_id IN ${IDS})`;
  // Open linked issues on them, but those an open request raised, which are that request's (AFK-14305): both
  // sides read through the partial index on open holds, the requests' once for every issue.
  const openIssues = (run: string) =>
    `WITH raised AS (
       SELECT q.request->>'linkedTodoId' AS id FROM todos q
        WHERE q.hold IS NOT NULL AND q.state = 'open' AND q.hold = 'request' AND q.request->>'linkedTodoId' IS NOT NULL
     )
     SELECT t.id, t.ref, t.title, t.product_id, p.name AS product_name, p.team_id, t.created_at, t.issue::text AS issue,
            (SELECT max(r.at) FROM issue_replies r WHERE r.todo_id = t.id AND NOT r.by_afk) AS last_reply
       FROM todos t JOIN products p ON p.id = t.product_id
      WHERE ${run} AND t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'issue' AND t.issue IS NOT NULL
        AND t.id NOT IN (SELECT id FROM raised)
      ORDER BY t.created_at, t.ref`;
  const issuesOf = db.prepare(openIssues(RUN));
  // A client's teams' alone, for its briefing's teams line and `read_teams` (AFK-14442).
  const issuesOfClient = db.prepare(openIssues(`${LIVE} AND p.client_id = ?`));
  const pausesOf = db.prepare(`SELECT p.team_id, p.id, p.name, p.agreement_paused_at FROM products p WHERE ${RUN} AND p.agreement_paused_at IS NOT NULL ORDER BY lower(p.name)`);

  /** Each request's raises and answers, oldest first, in one read whatever their number. */
  async function requestEvents(requestIds: readonly string[]): Promise<Map<string, RequestEvents>> {
    const out = new Map<string, RequestEvents>(requestIds.map((id) => [id, { raises: [], answers: [] }]));
    if (requestIds.length === 0) return out;
    for (const r of (await eventsOf.all(JSON.stringify(requestIds))) as EventRow[]) {
      const events = out.get(r.request_id)!;
      if (r.kind === "raise") events.raises.push(raiseOf(r));
      else events.answers.push(answerOf(r));
    }
    return out;
  }

  /**
   * The conversation a press joins or makes: the team's conversation of the
   * same how, typed into afk on the same day, or a new one recorded by `by`.
   * Called inside the press's transaction.
   */
  async function conversationFor(team: { id: string; clientId: string }, at: string, how: ConversationHow, by: Actor | null): Promise<string> {
    const found = (await sameDay.get(team.id, how, `${dayOf(at)}T00:00:00Z`, `${dayOf(at)}T00:00:00Z`)) as { id: string } | undefined;
    if (found) return found.id;
    const id = randomUUID();
    await db
      .prepare("INSERT INTO team_conversations (id, client_id, at, how, recorded, by_person_id, by_person_name) VALUES (?, ?, ?, ?, 'typed', ?, ?)")
      .run(id, team.clientId, at, how, by?.id ?? null, by?.name ?? null);
    await db.prepare("INSERT INTO conversation_teams (conversation_id, team_id, at) VALUES (?, ?, ?)").run(id, team.id, at);
    return id;
  }

  /**
   * Record raises and answers of one team's requests, in one transaction
   * with what the press decides by and writes beside them: `gate` runs
   * first, where the press locks the requests it names and refuses by what
   * they hold now, and `then` after the inserts, where it moves the request.
   * Both are the store's alone, since the transaction may run more than
   * once. A raise at a meeting or on a call is a conversation
   * (AFK-14150's answer of 17 Dec 2026), and every answer is one: each joins
   * or makes the team's conversation of its how on its day. Returns the
   * events' ids.
   */
  async function recordEvents(team: { id: string; clientId: string }, events: readonly NewEvent[], by: Actor | null, around: { gate?: () => Promise<void>; then?: () => Promise<void> } = {}): Promise<string[]> {
    return db.transaction(async () => {
      if (around.gate) await around.gate();
      const ids: string[] = [];
      for (const e of events) ids.push(await insertEvent(team, e, by));
      if (around.then) await around.then();
      return ids;
    })();
  }

  /** One raise or answer, in the team's conversation of its how that day where it is one (an answer, or a raise at a meeting or on a call). */
  async function insertEvent(team: { id: string; clientId: string }, e: NewEvent, by: Actor | null): Promise<string> {
    // An answer found elsewhere (AFK-14298) is no conversation with the team.
    const talked = e.kind === "answer" || e.how === "meeting" || e.how === "call";
    const conversationId = e.conversationId ?? (talked && e.how !== "elsewhere" ? await conversationFor(team, e.at, e.how, by) : null);
    const id = randomUUID();
    await db
      .prepare(
        `INSERT INTO request_events (id, request_id, team_id, kind, at, how, words, said_by, fullness, corrects, conversation_id, by_person_id, by_person_name, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)`,
      )
      .run(id, e.requestId, team.id, e.kind, e.at, e.how, ...answerColumns(e), conversationId, ...byColumns(by), "source" in e ? JSON.stringify(e.source) : null);
    return id;
  }

  /**
   * Record what a filed conversation gave (AFK-14297), across the teams
   * there, in one transaction: `gate` first, then each event `events`
   * makes from what the gate read, in the conversation, then `then`, then
   * `read_at`.
   */
  async function recordConversationEvents(
    conversationId: string,
    events: () => readonly { team: { id: string; clientId: string }; event: NewEvent }[],
    by: Actor | null,
    around: { gate?: () => Promise<void>; then?: () => Promise<void> } = {},
  ): Promise<string[]> {
    return db.transaction(async () => {
      if (around.gate) await around.gate();
      const ids: string[] = [];
      for (const { team, event } of events()) ids.push(await insertEvent(team, { ...event, conversationId }, by));
      if (around.then) await around.then();
      await db.prepare("UPDATE team_conversations SET read_at = statement_timestamp() WHERE id = ?").run(conversationId);
      return ids;
    })();
  }

  /**
   * File a conversation (AFK-14297): a row recorded `filed`, with its
   * transcript's document, and the teams there. Its reader is set once the
   * session that reads it starts. Each team is locked first (`lockTeamIn`),
   * and where one has been removed nothing is written and `gone` names it
   * (AFK-14467).
   */
  async function fileConversation(c: { clientId: string; at: string; how: ConversationHow; title: string | null; transcriptDocId: string; teamIds: readonly string[]; by: Actor | null }): Promise<{ id: string } | { gone: string }> {
    const id = randomUUID();
    return db.transaction(async () => {
      for (const t of c.teamIds) if (!(await lockTeamIn(db, t))) return { gone: t };
      await db
        .prepare("INSERT INTO team_conversations (id, client_id, at, how, title, transcript_doc_id, recorded, by_person_id, by_person_name) VALUES (?, ?, ?, ?, ?, ?, 'filed', ?, ?)")
        .run(id, c.clientId, c.at, c.how, c.title, c.transcriptDocId, ...byColumns(c.by));
      for (const t of c.teamIds) await db.prepare("INSERT INTO conversation_teams (conversation_id, team_id, at) VALUES (?, ?, ?)").run(id, t, c.at);
      return { id };
    })();
  }

  /** A conversation by id with the teams there, or null where there is none. */
  async function getConversation(id: string): Promise<FiledConversation | null> {
    const r = (await db.prepare("SELECT * FROM team_conversations WHERE id = ?").get(id)) as ConversationRow | undefined;
    if (!r) return null;
    const there = (await teamsThere.all(JSON.stringify([id]))) as { id: string; name: string }[];
    return {
      id: r.id,
      clientId: r.client_id,
      at: iso(r.at),
      how: r.how,
      title: r.title,
      transcriptDocId: r.transcript_doc_id,
      readerSessionId: r.reader_session_id,
      readAt: r.read_at === null ? null : iso(r.read_at),
      by: byOf(r.by_person_id, r.by_person_name) as Actor | null,
      teams: there.map((t) => ({ id: t.id, name: t.name })),
    };
  }

  /**
   * Name the session reading a filed conversation: only one not read yet,
   * and only where its reader is still `from` (null for none), so two
   * presses of Read it again start one reader. Whether it was set.
   */
  async function setConversationReader(id: string, sessionId: string, from: string | null): Promise<boolean> {
    const { changes } = await db
      .prepare("UPDATE team_conversations SET reader_session_id = ? WHERE id = ? AND recorded = 'filed' AND read_at IS NULL AND reader_session_id IS NOT DISTINCT FROM ?")
      .run(sessionId, id, from);
    return changes > 0;
  }

  /** The filed conversation a session was started to read, by its id, or null where it reads none. */
  async function conversationReadBy(sessionId: string): Promise<string | null> {
    const r = (await db.prepare("SELECT id FROM team_conversations WHERE reader_session_id = ?").get(sessionId)) as { id: string } | undefined;
    return r?.id ?? null;
  }

  /** Each team's newest conversation: when, how and its title, by team id; a team never met has none. */
  async function lastConversations(teamIds: readonly string[]): Promise<Map<string, { id: string; at: string; how: ConversationHow; title: string | null }>> {
    if (teamIds.length === 0) return new Map();
    const rows = (await lastOf.all(JSON.stringify(teamIds))) as { team_id: string; id: string; at: string | Date; how: ConversationHow; title: string | null }[];
    return new Map(rows.map((r) => [r.team_id, { id: r.id, at: iso(r.at), how: r.how, title: r.title }]));
  }

  /**
   * A team's newest conversations, newest first, each with the teams there
   * and what it gave. A filed one not read yet reads `reading`, naming its
   * reader, which the record turns to `not_read` where that session has ended.
   */
  async function teamConversations(teamId: string, limit: number): Promise<(TeamConversation & { readerSessionId?: string | null })[]> {
    const rows = (await conversationsOf.all(teamId, limit)) as ConversationRow[];
    if (rows.length === 0) return [];
    const ids = JSON.stringify(rows.map((r) => r.id));
    const [there, gave] = await Promise.all([teamsThere.all(ids), gaveOf.all(ids)]);
    const teams = groupBy(there as { conversation_id: string; id: string; name: string }[]);
    const given = groupBy(gave as { conversation_id: string; kind: "raise" | "answer"; request_id: string; title: string; product_id: string; words: string | null; said_by: string | null }[]);
    return rows.map((r) => ({
      id: r.id,
      at: iso(r.at),
      how: r.how,
      title: r.title,
      notes: r.notes,
      recorded: r.recorded,
      transcriptDocId: r.transcript_doc_id,
      ...(r.recorded === "filed" ? { read: r.read_at === null ? ("reading" as const) : ("read" as const), readerSessionId: r.reader_session_id } : {}),
      by: r.by_person_name === null ? null : { id: r.by_person_id ?? "", name: r.by_person_name },
      teams: (teams.get(r.id) ?? []).map((t) => ({ id: t.id, name: t.name })),
      gave: (given.get(r.id) ?? []).map((g) => ({ kind: g.kind, requestId: g.request_id, requestTitle: g.title, productId: g.product_id, words: g.words, saidBy: g.said_by })),
    }));
  }

  /**
   * Those of a team's newest conversations that were filed and are not read
   * yet, newest first, each naming its reader (AFK-14460): what the team's
   * item lists with Read it again, without what each gave.
   */
  async function unreadConversations(teamId: string, limit: number): Promise<{ id: string; at: string; how: ConversationHow; title: string | null; readerSessionId: string | null }[]> {
    const rows = (await unreadOf.all(teamId, limit)) as { id: string; at: string | Date; how: ConversationHow; title: string | null; reader_session_id: string | null }[];
    return rows.map((r) => ({ id: r.id, at: iso(r.at), how: r.how, title: r.title, readerSessionId: r.reader_session_id }));
  }

  /** The stall lines on each team, by team id, oldest first. */
  async function teamStalls(teamIds: readonly string[]): Promise<Map<string, StoredStall[]>> {
    const out = new Map<string, StoredStall[]>();
    if (teamIds.length === 0) return out;
    for (const r of (await stallsOf.all(JSON.stringify(teamIds))) as { team_id: string; key: string; since: string | Date }[]) {
      (out.get(r.team_id) ?? out.set(r.team_id, []).get(r.team_id)!).push({ key: r.key, since: iso(r.since) });
    }
    return out;
  }

  /**
   * Set a team's stall lines to `keep`: lines it lacks are put at `now`,
   * lines no longer in it are taken away, and lines it already has keep
   * their `since`. With `addNone`, as a press calls it, nothing is put. The
   * keys put, so the check pushes each once.
   */
  async function setStalls(teamId: string, keep: readonly string[], now: string, opts: { addNone?: boolean } = {}): Promise<string[]> {
    return db.transaction(async () => {
      const had = new Set(((await db.prepare("SELECT key FROM team_stalls WHERE team_id = ?").all(teamId)) as { key: string }[]).map((r) => r.key));
      const want = new Set(keep);
      for (const key of had) if (!want.has(key)) await db.prepare("DELETE FROM team_stalls WHERE team_id = ? AND key = ?").run(teamId, key);
      if (opts.addNone) return [];
      const put = keep.filter((k) => !had.has(k));
      for (const key of put) await db.prepare("INSERT INTO team_stalls (team_id, key, since) VALUES (?, ?, ?)").run(teamId, key, now);
      return put;
    })();
  }

  /** The teams the daily check has put a stall line on. */
  async function teamsWithStalls(): Promise<string[]> {
    return ((await db.prepare("SELECT DISTINCT team_id FROM team_stalls").all()) as { team_id: string }[]).map((r) => r.team_id);
  }

  /**
   * The open linked issues on the products these teams run, or every team's
   * with null, oldest first, in one read whatever their number (AFK-14305):
   * requests raised through each team's tracker, beside its requests. One an
   * open request raised is left out, since it shows once, as that request.
   * With `{ clientId }`, the teams of that client alone (AFK-14442).
   */
  async function teamIssues(teamIds: readonly string[] | null | { clientId: string }): Promise<StoredTeamIssue[]> {
    if (Array.isArray(teamIds) && teamIds.length === 0) return [];
    type Row = { id: string; ref: string; title: string; product_id: string; product_name: string; team_id: string; created_at: string | Date; issue: string; last_reply: string | Date | null };
    const ids = Array.isArray(teamIds) ? JSON.stringify(teamIds) : null;
    const rows = teamIds && "clientId" in teamIds ? await issuesOfClient.all(teamIds.clientId) : await issuesOf.all(ids, ids);
    return (rows as Row[]).map((r) => ({
      id: r.id,
      ref: r.ref,
      title: r.title,
      productId: r.product_id,
      productName: r.product_name,
      teamId: r.team_id,
      createdAt: iso(r.created_at),
      issue: JSON.parse(r.issue) as LinkedIssue,
      lastTeamReplyAt: r.last_reply ? iso(r.last_reply) : null,
    }));
  }

  /** The Working agreements these teams paused with their stop label, or every team's with null, on the products they run (AFK-14305). */
  async function teamPauses(teamIds: readonly string[] | null): Promise<StoredTeamPause[]> {
    if (teamIds?.length === 0) return [];
    const ids = teamIds ? JSON.stringify(teamIds) : null;
    type Row = { team_id: string; id: string; name: string; agreement_paused_at: string | Date };
    return ((await pausesOf.all(ids, ids)) as Row[]).map((r) => ({ teamId: r.team_id, productId: r.id, productName: r.name, pausedAt: iso(r.agreement_paused_at) }));
  }

  return { requestEvents, recordEvents, recordConversationEvents, fileConversation, getConversation, setConversationReader, conversationReadBy, teamsWithStalls, lastConversations, teamConversations, unreadConversations, teamStalls, setStalls, teamIssues, teamPauses };
}

/** An event's answer columns, words, who said them, how far they answer and what they correct: on a raise, only the words it was asked in and who asked, where a filed conversation gave them. */
function answerColumns(e: NewEvent): [string | null, string | null, AnswerFullness | null, string | null] {
  return e.kind === "answer" ? [e.words, e.saidBy, e.fullness, e.corrects] : [e.words ?? null, e.saidBy ?? null, null, null];
}

/** Who recorded it, by id and name, or nobody. */
const byColumns = (by: Actor | null): [string | null, string | null] => (by ? [by.id, by.name] : [null, null]);

function groupBy<T extends { conversation_id: string }>(rows: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) (m.get(r.conversation_id) ?? m.set(r.conversation_id, []).get(r.conversation_id)!).push(r);
  return m;
}

export type TeamItemStore = ReturnType<typeof makeTeamItem>;
