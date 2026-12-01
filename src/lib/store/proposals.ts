import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { Proposal, ProposalAnswer, ProposalMessage, ProposalSender, ProposalState, ProposalVersion, ShapeFigures } from "../domain/activity";
import type { Actor } from "../domain/jobs";

/**
 * Proposals (AFK-1951, P2 of AFK-1909's plan): the product manager's drawn
 * ideas, each an Inbox item of its own rather than a deck's slide. A row is
 * never deleted: a settled proposal is the record of what the user accepted,
 * rejected or redirected, and History reads it.
 *
 * Its versions are its design's. `propose` adds one each time the design is
 * published again; a person's answer is written on the newest, once, and only
 * a person's press writes one (the routes under `/api/proposals`).
 */

interface ProposalRow {
  id: string;
  product_id: string;
  title: string;
  line: string;
  points: string;
  design_id: string | null;
  from_job: ProposalSender | null;
  figures: string | null;
  state: ProposalState;
  place_position: number | null;
  epic_id: string | null;
  slide_id: string | null;
  architecture_trust_todo_id: string | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
  settled_note: string | null;
  settled_by_person_id: string | null;
  settled_by_person_name: string | null;
}

interface VersionRow {
  proposal_id: string;
  version: number;
  changed: string;
  created_at: string;
  answer: ProposalAnswer | null;
  note: string | null;
  answered_at: string | null;
  answered_by_person_id: string | null;
  answered_by_person_name: string | null;
}

interface MessageRow {
  id: string;
  proposal_id: string;
  version: number;
  from_kind: "person" | "agent";
  body: string;
  person_id: string | null;
  person_name: string | null;
  created_at: string;
}

const NOW = "statement_timestamp()";

function actor(id: string | null, name: string | null): Actor | null {
  return id ? { id, name: name ?? "" } : null;
}

function versionOf(r: VersionRow): ProposalVersion {
  return {
    version: r.version,
    changed: JSON.parse(r.changed) as string[],
    at: r.created_at,
    answer: r.answer,
    note: r.note,
    answeredAt: r.answered_at,
    answeredBy: actor(r.answered_by_person_id, r.answered_by_person_name),
  };
}

function messageOf(r: MessageRow): ProposalMessage {
  return {
    id: r.id,
    version: r.version,
    from: r.from_kind,
    body: r.body,
    at: r.created_at,
    by: actor(r.person_id, r.person_name),
  };
}

function proposalOf(r: ProposalRow, versions: VersionRow[], messages: MessageRow[]): Proposal {
  const vs = versions.map(versionOf).sort((a, b) => a.version - b.version);
  return {
    id: r.id,
    productId: r.product_id,
    title: r.title,
    line: r.line,
    points: JSON.parse(r.points) as string[],
    designId: r.design_id,
    fromJob: r.from_job ?? "product_manager",
    figures: r.figures ? (JSON.parse(r.figures) as ShapeFigures) : null,
    version: vs.at(-1)?.version ?? 0,
    versions: vs,
    messages: messages.map(messageOf),
    state: r.state,
    placePosition: r.place_position,
    epicId: r.epic_id,
    slideId: r.slide_id,
    architectureTrustTodoId: r.architecture_trust_todo_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    settledAt: r.settled_at,
    settledBy: actor(r.settled_by_person_id, r.settled_by_person_name),
    settledNote: r.settled_note,
  };
}

export function makeProposals(db: PgDb) {
  const getStmt = db.prepare("SELECT * FROM proposals WHERE id = ?");
  const versionsStmt = db.prepare("SELECT * FROM proposal_versions WHERE proposal_id = ? ORDER BY version");
  const messagesStmt = db.prepare("SELECT * FROM proposal_messages WHERE proposal_id = ? ORDER BY created_at, rowid");
  const openForDesignStmt = db.prepare("SELECT * FROM proposals WHERE design_id = ? AND state = 'open'");
  const insertStmt = db.prepare(
    `INSERT INTO proposals (id, product_id, title, line, points, design_id, place_position, creator_session_id, architecture_trust_todo_id, from_job, figures)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertVersionStmt = db.prepare(
    "INSERT INTO proposal_versions (proposal_id, version, changed) VALUES (?, ?, ?) ON CONFLICT (proposal_id, version) DO NOTHING",
  );
  const insertMessageStmt = db.prepare(
    `INSERT INTO proposal_messages (id, proposal_id, version, from_kind, body, person_id, person_name, session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const touchStmt = db.prepare(`UPDATE proposals SET updated_at = ${NOW} WHERE id = ?`);
  const answerStmt = db.prepare(
    `UPDATE proposal_versions SET answer = ?, note = ?, answered_at = ${NOW}, answered_by_person_id = ?, answered_by_person_name = ?
      WHERE proposal_id = ? AND version = ? AND answer IS NULL`,
  );
  const settleStmt = db.prepare(
    `UPDATE proposals SET state = ?, settled_at = ${NOW}, settled_note = ?, settled_by_person_id = ?, settled_by_person_name = ?
      WHERE id = ? AND state = 'open'`,
  );
  const unanswerStmt = db.prepare(
    `UPDATE proposal_versions SET answer = NULL, note = NULL, answered_at = NULL, answered_by_person_id = NULL, answered_by_person_name = NULL
      WHERE proposal_id = ? AND version = ? AND answer = 'accepted'`,
  );
  const unsettleStmt = db.prepare(
    `UPDATE proposals SET state = 'open', settled_at = NULL, settled_note = NULL, settled_by_person_id = NULL, settled_by_person_name = NULL
      WHERE id = ? AND state = 'accepted'`,
  );
  const reviseStmt = db.prepare("UPDATE proposals SET title = ?, line = ?, points = ? WHERE id = ?");
  const epicStmt = db.prepare("UPDATE proposals SET epic_id = ? WHERE id = ? AND epic_id IS NULL");
  const placeStmt = db.prepare("UPDATE proposals SET place_position = ? WHERE id = ?");
  const architectureStmt = db.prepare(`UPDATE proposals SET architecture_trust_todo_id = ?, updated_at = ${NOW} WHERE id = ? AND state = 'open'`);
  const carryingStmt = db.prepare(
    `SELECT id, title, architecture_trust_todo_id FROM proposals
      WHERE state = 'open' AND architecture_trust_todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
  );

  async function getProposal(id: string): Promise<Proposal | null> {
    const row = (await getStmt.get(id)) as ProposalRow | undefined;
    if (!row) return null;
    return proposalOf(row, (await versionsStmt.all(id)) as VersionRow[], (await messagesStmt.all(id)) as MessageRow[]);
  }

  /** Many proposals with their versions and messages, in three statements whatever the list. */
  async function proposalsWhere(where: string, args: unknown[]): Promise<Proposal[]> {
    const rows = (await db.prepare(`SELECT * FROM proposals WHERE ${where} ORDER BY created_at, rowid`).all(...args)) as ProposalRow[];
    if (rows.length === 0) return [];
    const ids = JSON.stringify(rows.map((r) => r.id));
    const versions = (await db
      .prepare("SELECT * FROM proposal_versions WHERE proposal_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(ids)) as VersionRow[];
    const messages = (await db
      .prepare(
        "SELECT * FROM proposal_messages WHERE proposal_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY created_at, rowid",
      )
      .all(ids)) as MessageRow[];
    return rows.map((r) => proposalOf(r, versions.filter((v) => v.proposal_id === r.id), messages.filter((m) => m.proposal_id === r.id)));
  }

  /**
   * Every open proposal on these products, and every one rejected with no
   * words, whose why the product manager may be asking: the Inbox's items.
   * A rejected one leaves this list once the person says why
   * (`giveRejectWhy`), so it never grows with the board's history.
   */
  async function listOpenProposalsIn(productIds: string[]): Promise<Proposal[]> {
    if (productIds.length === 0) return [];
    return proposalsWhere(
      "product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND (state = 'open' OR (state = 'rejected' AND settled_note IS NULL))",
      [JSON.stringify([...new Set(productIds)])],
    );
  }

  /** A wordless Reject's why, once the person gives it in the conversation: false where it already had words, or isn't rejected. */
  async function giveRejectWhy(id: string, why: string): Promise<boolean> {
    return (await db.prepare("UPDATE proposals SET settled_note = ? WHERE id = ? AND state = 'rejected' AND settled_note IS NULL").run(why, id)).changes > 0;
  }

  /** Proposals settled since `since` on these products: History's rows. */
  async function listSettledProposalsIn(productIds: string[], since: string): Promise<Proposal[]> {
    if (productIds.length === 0) return [];
    return proposalsWhere(
      "product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND state != 'open' AND settled_at >= ?",
      [JSON.stringify([...new Set(productIds)]), since],
    );
  }

  /** Every proposal of one product, open first and then newest settled: what `read_proposal` lists. */
  async function listProposals(productId: string): Promise<Proposal[]> {
    return proposalsWhere("product_id = ?", [productId]);
  }

  /** The open proposal drawn on this design, if one is: a design shows one open proposal. */
  async function openProposalForDesign(designId: string): Promise<Proposal | null> {
    const row = (await openForDesignStmt.get(designId)) as ProposalRow | undefined;
    return row ? getProposal(row.id) : null;
  }

  async function createProposal(input: {
    productId: string;
    title: string;
    line: string;
    points: string[];
    /** Null only on the architect's, which carries its Architecture change instead (AFK-2434). */
    designId: string | null;
    version: number;
    placePosition?: number | null;
    sessionId: string | null;
    /** The trust todo of the Architecture change it carries (AFK-2432). */
    architectureTrustTodoId?: string | null;
    /** Who sends it, the product manager unless named, and the architect's figures (AFK-2434). */
    fromJob?: ProposalSender;
    figures?: ShapeFigures | null;
  }): Promise<Proposal> {
    const id = randomUUID();
    await db.transaction(async () => {
      await insertStmt.run(
        id,
        input.productId,
        input.title,
        input.line,
        JSON.stringify(input.points),
        input.designId,
        input.placePosition ?? null,
        input.sessionId,
        input.architectureTrustTodoId ?? null,
        input.fromJob ?? "product_manager",
        input.figures ? JSON.stringify(input.figures) : null,
      );
      await insertVersionStmt.run(id, input.version, "[]");
    })();
    return (await getProposal(id))!;
  }

  /**
   * A new version, the design published again: unread again in the Inbox.
   * False where that version is already on it. The words may change with it.
   */
  async function addProposalVersion(
    id: string,
    version: number,
    changed: string[],
    words: { title?: string; line?: string; points?: string[] } = {},
  ): Promise<boolean> {
    return db.transaction(async () => {
      const row = (await getStmt.get(id)) as ProposalRow | undefined;
      if (!row || row.state !== "open") return false;
      if ((await insertVersionStmt.run(id, version, JSON.stringify(changed))).changes === 0) return false;
      await reviseStmt.run(words.title ?? row.title, words.line ?? row.line, JSON.stringify(words.points ?? JSON.parse(row.points)), id);
      await touchStmt.run(id);
      return true;
    })();
  }

  /**
   * A person's answer on the newest version, once. Accept and Reject settle
   * the proposal; Redirect leaves it open for the redraw. Null where it was
   * already settled, or that version already answered.
   */
  async function answerProposal(id: string, answer: ProposalAnswer, note: string | null, by: Actor | null): Promise<Proposal | null> {
    return db.transaction(async () => {
      const row = (await getStmt.get(id)) as ProposalRow | undefined;
      if (!row || row.state !== "open") return null;
      const newest = ((await versionsStmt.all(id)) as VersionRow[]).at(-1);
      if (!newest) return null;
      if ((await answerStmt.run(answer, note, by?.id ?? null, by?.name ?? null, id, newest.version)).changes === 0) return null;
      if (answer !== "redirected") await settleStmt.run(answer, note, by?.id ?? null, by?.name ?? null, id);
      return getProposal(id);
    })();
  }

  /**
   * An Accept's claim put back (AFK-4462): the Accept answered the proposal
   * before writing the Architecture change it carries, so a Reject racing it
   * finds the proposal answered, and the write was then refused. The version
   * this Accept answered is unanswered and the proposal open again, as before
   * the press. False where the proposal no longer reads accepted on it.
   */
  async function unanswerAccept(id: string, version: number): Promise<boolean> {
    return db.transaction(async () => {
      if ((await unanswerStmt.run(id, version)).changes === 0) return false;
      await unsettleStmt.run(id);
      return true;
    })();
  }

  /** The product manager takes a proposal back without an answer. False where it was not open. */
  async function withdrawProposal(id: string, why: string): Promise<boolean> {
    return (await settleStmt.run("withdrawn", why, null, null, id)).changes > 0;
  }

  /** One line of the conversation: a person's from the box, or the product manager's reply, which makes the item unread again. */
  async function addProposalMessage(
    id: string,
    from: "person" | "agent",
    body: string,
    by: { person?: Actor | null; sessionId?: string | null } = {},
  ): Promise<ProposalMessage | null> {
    const proposal = await getProposal(id);
    if (!proposal) return null;
    const mid = randomUUID();
    await insertMessageStmt.run(mid, id, proposal.version, from, body, by.person?.id ?? null, by.person?.name ?? null, by.sessionId ?? null);
    if (from === "agent") await touchStmt.run(id);
    return (await getProposal(id))?.messages.find((m) => m.id === mid) ?? null;
  }

  /** The epic an accepted proposal's build was filed as, once. */
  async function setProposalEpic(id: string, epicId: string): Promise<boolean> {
    return (await epicStmt.run(epicId, id)).changes > 0;
  }

  /**
   * The Architecture change an open proposal carries, by its trust todo
   * (AFK-2432), or null to carry none: unread again, as the item changes.
   * False where it is not open.
   */
  async function setProposalArchitecture(id: string, trustTodoId: string | null): Promise<boolean> {
    return (await architectureStmt.run(trustTodoId, id)).changes > 0;
  }

  /**
   * The open proposals carrying these trust todos' Architecture changes, by
   * trust todo, each by its id and title: one statement whatever the list,
   * for the Inbox's read and the architect page's.
   */
  async function openProposalsCarrying(trustTodoIds: string[]): Promise<Map<string, { id: string; title: string }>> {
    if (trustTodoIds.length === 0) return new Map();
    const rows = (await carryingStmt.all(JSON.stringify([...new Set(trustTodoIds)]))) as { id: string; title: string; architecture_trust_todo_id: string }[];
    return new Map(rows.map((r) => [r.architecture_trust_todo_id, { id: r.id, title: r.title }]));
  }

  /** Where *What to place next* put it (AFK-1952); null takes it off the list. */
  async function setProposalPlace(id: string, position: number | null): Promise<void> {
    await placeStmt.run(position, id);
  }

  /**
   * The kick-off slide that shows this proposal on the stage (AFK-1955): a
   * kick-off carries the first milestone's proposals as records, each also
   * a slide, and an answer on either is written on both.
   */
  async function showProposalOnSlide(id: string, slideId: string): Promise<void> {
    await db.prepare("UPDATE proposals SET slide_id = ? WHERE id = ?").run(slideId, id);
  }

  /** The proposal a slide shows, where it shows one. */
  async function proposalOnSlide(slideId: string): Promise<Proposal | null> {
    const row = (await db.prepare("SELECT id FROM proposals WHERE slide_id = ? ORDER BY rowid DESC LIMIT 1").get(slideId)) as { id: string } | undefined;
    return row ? getProposal(row.id) : null;
  }

  return {
    showProposalOnSlide,
    proposalOnSlide,
    getProposal,
    listOpenProposalsIn,
    giveRejectWhy,
    listSettledProposalsIn,
    listProposals,
    openProposalForDesign,
    createProposal,
    addProposalVersion,
    answerProposal,
    unanswerAccept,
    withdrawProposal,
    addProposalMessage,
    setProposalEpic,
    setProposalPlace,
    setProposalArchitecture,
    openProposalsCarrying,
  };
}

export type Proposals = ReturnType<typeof makeProposals>;
