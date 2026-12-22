import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { Actor } from "../domain/jobs";
import type { ConversationHow } from "../domain/requests";
import type { TeamNote, TeamPerson } from "../domain/teams";
import { makeRequests, makeTidies } from "./requests";
import { makeTeamItem } from "./team-item";
import { makeAskTeams } from "./ask-teams";
import { lockTeamIn } from "./team-lock";
import { makePersonStates } from "./person-states";
import { makeTeamProposals } from "./team-proposals";

/** A team as the store keeps it: its products by name, before a reader's sight decides which open. */
export interface StoredTeam {
  id: string;
  clientId: string;
  name: string;
  people: TeamPerson[];
  holder: Actor | null;
  products: { id: string; name: string; slug: string }[];
  nextConversationAt: string | null;
  createdAt: string;
}

/** A team write the store refuses, with words for the person who asked: a name taken, a product that isn't the client's to give. */
export class TeamRefused extends Error {}

interface TeamRow {
  id: string;
  client_id: string;
  name: string;
  holder_person_id: string | null;
  holder_name: string | null;
  next_conversation_at: string | Date | null;
  created_at: string | Date;
}

/** `name`, or the first of `name (2)`, `name (3)`… no team of the client has: a new unmanaged product's team (`createProduct`). */
export async function freeTeamNameIn(db: PgDb, clientId: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name} (${n})`;
    if (!(await db.prepare("SELECT 1 FROM teams WHERE client_id = ? AND lower(name) = lower(?)").get(clientId, candidate))) return candidate;
  }
}

/**
 * An unmanaged product's team, in its making's transaction (AFK-14294):
 * the client's team `teamId` names, or a new one of the product's name (the
 * first free one), with no holder. A managed product names none, and one
 * named for it is refused. A named team is held by `lockTeamIn` to the
 * transaction's end, so `removeTeam` waits for the tie and refuses it, or
 * the tie finds no team (AFK-14508).
 */
export async function teamForNewProduct(db: PgDb, p: { id: string; name: string; clientId: string; managed: boolean; teamId?: string }): Promise<void> {
  if (p.managed) {
    if (p.teamId) throw new TeamRefused("A product afk runs names no team: only a product another team runs does.");
    return;
  }
  const teamId = p.teamId ?? randomUUID();
  if (p.teamId) await refuseOtherClients(db, p.teamId, p.clientId);
  else await db.prepare("INSERT INTO teams (id, client_id, name) VALUES (?, ?, ?)").run(teamId, p.clientId, await freeTeamNameIn(db, p.clientId, p.name));
  await db.prepare("UPDATE products SET team_id = ? WHERE id = ?").run(teamId, p.id);
}

/** Refuses a team that isn't the client's own, or is gone, once `lockTeamIn` holds it (AFK-14508). */
async function refuseOtherClients(db: PgDb, teamId: string, clientId: string): Promise<void> {
  const refusal = "A product is run only by a team of the client the product belongs to.";
  if (!(await lockTeamIn(db, teamId))) throw new TeamRefused(refusal);
  const team = (await db.prepare("SELECT client_id FROM teams WHERE id = ?").get(teamId)) as { client_id: string } | undefined;
  if (team?.client_id !== clientId) throw new TeamRefused(refusal);
}

const iso = (v: string | Date): string => (typeof v === "string" ? v : v.toISOString());

type NoteRow = {
  id: string;
  text: string;
  by_person_id: string | null;
  by_person_name: string | null;
  at: string | Date;
  conversation_id: string | null;
  from_at: string | Date | null;
  from_how: ConversationHow | null;
};

/** A note as the record shows it: what it says, who wrote it, when, and the conversation it came from. */
function noteOf(n: NoteRow): TeamNote {
  const note: TeamNote = { id: n.id, text: n.text, by: n.by_person_id ? { id: n.by_person_id, name: n.by_person_name ?? "" } : null, at: iso(n.at) };
  return n.conversation_id && n.from_at && n.from_how ? { ...note, from: { id: n.conversation_id, at: iso(n.from_at), how: n.from_how } } : note;
}

/** The team columns every read takes, its holder named from `people` at the read. */
const TEAM = `t.id, t.client_id, t.name, t.holder_person_id, p.name AS holder_name, t.next_conversation_at, t.created_at
  FROM teams t LEFT JOIN people p ON p.id = t.holder_person_id`;

/** A sentence of a removal's refusal, where there is anything to name; none otherwise. */
const ifAny = <T>(xs: T[], words: (xs: T[]) => string): string[] => (xs.length > 0 ? [words(xs)] : []);

/** Todos as a refusal names them: each ref and title. */
const named = (xs: { ref: string; title: string }[]): string => xs.map((x) => `${x.ref} ${x.title}`).join(", ");

/** The word for one, or for more. */
const oneOr = (xs: unknown[], one: string, more: string): string => (xs.length === 1 ? one : more);

/**
 * A client's teams (AFK-14294): the record of each outside team its work
 * waits on, its people by name and role, its holder, the unmanaged
 * products it runs (`products.team_id`) and how it works. A name is unique
 * within its client, checked inside the write's transaction, which no other
 * transaction interleaves with (`connection.ts`).
 */
export function makeTeams(db: PgDb) {
  const requests = makeRequests(db);
  const askTeams = makeAskTeams(db);
  const states = makePersonStates(db);
  const proposals = makeTeamProposals(db);
  const people = db.prepare("SELECT team_id, name, role FROM team_people WHERE team_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY team_id, position");
  // A team's newest notes, or those before one note, newest first, seeking idx_team_notes_team from the
  // note's (at, seq); and how many there are. A note that isn't the team's is before nothing.
  const BEFORE = "(at, seq) < (SELECT at, seq FROM team_notes WHERE id = ? AND team_id = ?)";
  // A note a conversation gave names it, with when and how it was (AFK-14297).
  const FROM = (col: string) => `(SELECT c.${col} FROM team_conversations c WHERE c.id = team_notes.conversation_id) AS from_${col}`;
  const NOTE = `SELECT id, text, by_person_id, by_person_name, at, conversation_id, ${FROM("at")}, ${FROM("how")} FROM team_notes WHERE team_id = ?`;
  const newestNotes = db.prepare(`${NOTE} ORDER BY at DESC, seq DESC LIMIT ?`);
  const notesBefore = db.prepare(`${NOTE} AND ${BEFORE} ORDER BY at DESC, seq DESC LIMIT ?`);
  const notesCount = db.prepare("SELECT count(*) AS n FROM team_notes WHERE team_id = ?");
  const countBefore = db.prepare(`SELECT count(*) AS n FROM team_notes WHERE team_id = ? AND ${BEFORE}`);
  const products = db.prepare(
    `SELECT id, name, slug, team_id FROM products
      WHERE team_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY lower(name)`,
  );
  const nameTaken = db.prepare("SELECT id FROM teams WHERE client_id = ? AND lower(name) = lower(?) AND id <> ?");

  /** Rows read whole: each with its people and products, in two statements whatever their number. Notes are the record's alone (`teamNotes`). */
  async function whole(rows: TeamRow[]): Promise<StoredTeam[]> {
    if (rows.length === 0) return [];
    const ids = JSON.stringify(rows.map((r) => r.id));
    const [ps, prs] = await Promise.all([people.all(ids), products.all(ids)]);
    const by = <T extends { team_id: string }>(list: T[]) => {
      const m = new Map<string, T[]>();
      for (const x of list) (m.get(x.team_id) ?? m.set(x.team_id, []).get(x.team_id)!).push(x);
      return m;
    };
    const peopleOf = by(ps as { team_id: string; name: string; role: string }[]);
    const productsOf = by(prs as { team_id: string; id: string; name: string; slug: string }[]);
    return rows.map((r) => ({
      id: r.id,
      clientId: r.client_id,
      name: r.name,
      people: (peopleOf.get(r.id) ?? []).map((p) => ({ name: p.name, role: p.role })),
      // A holder whose person row went names nobody.
      holder: r.holder_person_id && r.holder_name !== null ? { id: r.holder_person_id, name: r.holder_name } : null,
      products: (productsOf.get(r.id) ?? []).map((p) => ({ id: p.id, name: p.name, slug: p.slug })),
      nextConversationAt: r.next_conversation_at ? iso(r.next_conversation_at) : null,
      createdAt: iso(r.created_at),
    }));
  }

  async function refuseTakenName(clientId: string, name: string, except: string): Promise<void> {
    if (await nameTaken.get(clientId, name, except)) throw new TeamRefused(`${name} is already a team of this client. Pick another name.`);
  }

  async function writePeople(teamId: string, list: TeamPerson[]): Promise<void> {
    await db.prepare("DELETE FROM team_people WHERE team_id = ?").run(teamId);
    for (const [i, p] of list.entries()) {
      await db.prepare("INSERT INTO team_people (team_id, position, name, role) VALUES (?, ?, ?, ?)").run(teamId, i, p.name, p.role);
    }
  }

  /** Tie each product to the team: only the client's unmanaged products, each moving off any team it ran under. */
  async function tieProducts(teamId: string, clientId: string, productIds: readonly string[]): Promise<void> {
    for (const id of productIds) {
      const row = (await db.prepare("SELECT name, client_id, managed FROM products WHERE id = ?").get(id)) as
        | { name: string; client_id: string; managed: boolean }
        | undefined;
      if (!row || row.client_id !== clientId) throw new TeamRefused("A team runs only its own client's products.");
      if (row.managed !== false) throw new TeamRefused(`${row.name} is managed: afk runs it, so no outside team does.`);
      await db.prepare("UPDATE products SET team_id = ? WHERE id = ?").run(teamId, id);
    }
  }

  /** The team that runs a product, by id and name (AFK-14305), or null where it names none, as a managed product never does. */
  async function teamOfProduct(productId: string): Promise<{ id: string; name: string } | null> {
    const row = (await db.prepare("SELECT t.id, t.name FROM products p JOIN teams t ON t.id = p.team_id WHERE p.id = ?").get(productId)) as { id: string; name: string } | undefined;
    return row ?? null;
  }

  /** The name of the team that runs each of a client's unmanaged products, by product id (AFK-14305): one read for the client's landscape. */
  async function runByOfClient(clientId: string): Promise<Map<string, string>> {
    const rows = (await db
      .prepare("SELECT p.id, t.name FROM products p JOIN teams t ON t.id = p.team_id WHERE p.client_id = ? AND p.managed = false")
      .all(clientId)) as { id: string; name: string }[];
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** A client's unmanaged products, live and archived, with the team each runs under: what an Admin ties to a team. */
  async function unmanagedOfClient(clientId: string): Promise<{ id: string; name: string; teamId: string | null }[]> {
    const rows = (await db
      .prepare("SELECT id, name, team_id FROM products WHERE client_id = ? AND managed = false ORDER BY lower(name)")
      .all(clientId)) as { id: string; name: string; team_id: string | null }[];
    return rows.map((r) => ({ id: r.id, name: r.name, teamId: r.team_id }));
  }

  /**
   * A page of a team's notes, oldest first: its newest `limit`, or the
   * `limit` before the note `before`, and how many are older than the page,
   * bounded whatever the team's history.
   */
  async function teamNotes(teamId: string, limit: number, before: string | null = null): Promise<{ notes: TeamNote[]; older: number }> {
    const [rows, count] = await Promise.all([
      (before ? notesBefore.all(teamId, before, teamId, limit) : newestNotes.all(teamId, limit)) as Promise<NoteRow[]>,
      (before ? countBefore.get(teamId, before, teamId) : notesCount.get(teamId)) as Promise<{ n: number | string }>,
    ]);
    const notes = rows.reverse().map(noteOf);
    return { notes, older: Number(count.n) - notes.length };
  }

  async function listTeams(clientId: string): Promise<StoredTeam[]> {
    return whole((await db.prepare(`SELECT ${TEAM} WHERE t.client_id = ? ORDER BY lower(t.name)`).all(clientId)) as TeamRow[]);
  }

  /** Teams by id, each read whole, in three statements whatever their number (AFK-14296); a team not there is left out. */
  async function teamsByIds(ids: readonly string[]): Promise<StoredTeam[]> {
    if (ids.length === 0) return [];
    return whole((await db.prepare(`SELECT ${TEAM} WHERE t.id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY lower(t.name)`).all(JSON.stringify(ids))) as TeamRow[]);
  }

  /** Teams by id, each by its name and holder alone, in one statement whatever their number (AFK-14299): what a wait on a request names. */
  async function teamHeadsByIds(ids: readonly string[]): Promise<{ id: string; name: string; holder: { id: string; name: string } | null }[]> {
    if (ids.length === 0) return [];
    const rows = (await db.prepare(`SELECT ${TEAM} WHERE t.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`).all(JSON.stringify(ids))) as TeamRow[];
    return rows.map((r) => ({ id: r.id, name: r.name, holder: r.holder_person_id && r.holder_name !== null ? { id: r.holder_person_id, name: r.holder_name } : null }));
  }

  async function getTeam(id: string): Promise<StoredTeam | null> {
    const row = (await db.prepare(`SELECT ${TEAM} WHERE t.id = ?`).get(id)) as TeamRow | undefined;
    return row ? (await whole([row]))[0] : null;
  }

  /** A team's client and holder, by its id alone: what the gate reads at each call (the Security standard's `addressed`). */
  async function teamAt(id: string): Promise<{ clientId: string; holderId: string | null } | null> {
    const row = (await db.prepare("SELECT client_id, holder_person_id FROM teams WHERE id = ?").get(id)) as
      | { client_id: string; holder_person_id: string | null }
      | undefined;
    return row ? { clientId: row.client_id, holderId: row.holder_person_id } : null;
  }

  /**
   * Whether the team is still there, its row held FOR SHARE to the end of the
   * caller's transaction (`lockTeamIn`): a request's or an Ask's filing's
   * last check of its team, inside the insert's transaction (AFK-14415).
   */
  async function lockTeam(id: string): Promise<boolean> {
    return lockTeamIn(db, id);
  }

  /** Add a team to a client. Refused where its name is taken or a product isn't the client's unmanaged one. */
  async function createTeam(input: {
    clientId: string;
    name: string;
    people: TeamPerson[];
    holderPersonId: string | null;
    productIds: readonly string[];
    by: Actor | null;
    /** The proposal it adds (AFK-14771), settled in the same transaction, and what the person changed of it; none where none. */
    proposal?: { id: string; changes: string[] };
  }): Promise<StoredTeam> {
    const id = randomUUID();
    await db.transaction(async () => {
      await refuseTakenName(input.clientId, input.name, "");
      await db
        .prepare("INSERT INTO teams (id, client_id, name, holder_person_id, created_by_person_id) VALUES (?, ?, ?, ?, ?)")
        .run(id, input.clientId, input.name, input.holderPersonId, input.by?.id ?? null);
      await writePeople(id, input.people);
      await tieProducts(id, input.clientId, input.productIds);
      if (input.proposal) await settleAdded(input.proposal, id, input.clientId, input.by);
    })();
    return (await getTeam(id))!;
  }

  /** Change a team's name, people or next conversation's date: each only where given. Null where the team isn't there. */
  async function updateTeam(
    id: string,
    patch: { name?: string; people?: TeamPerson[]; nextConversationAt?: string | null },
  ): Promise<StoredTeam | null> {
    const found = await db.transaction(async () => {
      const at = await teamAt(id);
      if (!at) return false;
      if (patch.name !== undefined) {
        await refuseTakenName(at.clientId, patch.name, id);
        await db.prepare("UPDATE teams SET name = ? WHERE id = ?").run(patch.name, id);
      }
      if (patch.people) await writePeople(id, patch.people);
      if (patch.nextConversationAt !== undefined) {
        await db.prepare("UPDATE teams SET next_conversation_at = ? WHERE id = ?").run(patch.nextConversationAt, id);
      }
      return true;
    })();
    return found ? getTeam(id) : null;
  }

  /** Settle the proposal a new team adds, or refuse the add where someone settled it first, so no proposal makes two teams (AFK-14771). */
  async function settleAdded(proposal: { id: string; changes: string[] }, teamId: string, clientId: string, by: Actor | null): Promise<void> {
    const how = proposal.changes.length > 0 ? { state: "changed" as const, teamId, by, changes: proposal.changes } : { state: "added" as const, teamId, by };
    if (!(await proposals.settleTeamProposal(proposal.id, clientId, how))) throw new TeamRefused("Someone settled this proposal since you opened it, so nothing was added.");
  }

  async function setTeamHolder(id: string, personId: string | null): Promise<StoredTeam | null> {
    const { changes } = await db.prepare("UPDATE teams SET holder_person_id = ? WHERE id = ?").run(personId, id);
    return changes > 0 ? getTeam(id) : null;
  }

  /**
   * Move products onto a team: each one of its client's unmanaged products,
   * off the team it ran under. A product never runs under no team, so none
   * leaves a team but by moving to another. The team is held by `lockTeam`
   * first, so a removal never leaves a product naming it (AFK-14508).
   */
  async function tieTeamProducts(id: string, productIds: readonly string[]): Promise<StoredTeam | null> {
    const found = await db.transaction(async () => {
      if (!(await lockTeam(id))) return false;
      const at = await teamAt(id);
      if (!at) return false;
      await tieProducts(id, at.clientId, productIds);
      return true;
    })();
    return found ? getTeam(id) : null;
  }

  /** Add a note to a team, behind `lockTeam` in one transaction, so a removal never leaves it behind (AFK-14467). Null where the team isn't there. */
  async function addTeamNote(id: string, text: string, by: Actor | null): Promise<StoredTeam | null> {
    const found = await db.transaction(async () => {
      if (!(await lockTeam(id))) return false;
      await db
        .prepare("INSERT INTO team_notes (id, team_id, text, by_person_id, by_person_name, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), id, text, by?.id ?? null, by?.name ?? null, new Date().toISOString());
      return true;
    })();
    return found ? getTeam(id) : null;
  }

  /** Why a team can't be removed now: each product it runs, its open requests, the open Asks naming it, and the open Asks blocked on it, each sentence led by the team. */
  async function removalRefusals(id: string): Promise<string[]> {
    const runs = (await db.prepare("SELECT name FROM products WHERE team_id = ? ORDER BY lower(name)").all(id)) as { name: string }[];
    const open = await requests.openRequestsOfTeam(id);
    const asks = await askTeams.openAsksOfTeam(id);
    const blocked = await states.asksBlockedOnTeam(id);
    const why = [
      ...ifAny(runs, (xs) => `runs ${xs.map((r) => r.name).join(", ")}. Give each another team first.`),
      ...ifAny(open, (xs) => `has open requests: ${named(xs)}. Close each, or move the work waiting on it to another team's request, first.`),
      ...ifAny(asks, (xs) => `is named by open ${oneOr(xs, "Ask", "Asks")}: ${named(xs)}. Close ${oneOr(xs, "it", "each")} first.`),
      ...ifAny(blocked, (xs) => `blocks open ${oneOr(xs, "Ask", "Asks")}: ${named(xs)}. Change where ${oneOr(xs, "it stands", "each stands")} first.`),
    ];
    return why.map((w, i) => `${i === 0 ? "This team" : "It"} ${w}`);
  }

  /**
   * What a filed conversation showed of a team (AFK-14297): who spoke for
   * it, appended to its people where no one of that name (in any case) is
   * there yet, up to `max` people in all, and how it works, each note naming the
   * conversation. No transaction of its own: called inside the one that
   * records the conversation's answers and raises. The names it added.
   */
  async function learnFromConversation(teamId: string, learnt: { conversationId: string; people: readonly TeamPerson[]; notes: readonly string[]; max: number }, by: Actor | null): Promise<string[]> {
    const { conversationId, max } = learnt;
    const had = (await db.prepare("SELECT name, position FROM team_people WHERE team_id = ? ORDER BY position").all(teamId)) as { name: string; position: number }[];
    const names = new Set(had.map((p) => p.name.toLowerCase()));
    let position = had.length === 0 ? 0 : had[had.length - 1].position + 1;
    const added: string[] = [];
    for (const p of learnt.people) {
      if (names.has(p.name.toLowerCase()) || names.size >= max) continue;
      names.add(p.name.toLowerCase());
      await db.prepare("INSERT INTO team_people (team_id, position, name, role) VALUES (?, ?, ?, ?)").run(teamId, position++, p.name, p.role);
      added.push(p.name);
    }
    for (const text of learnt.notes) {
      await db
        .prepare("INSERT INTO team_notes (id, team_id, text, by_person_id, by_person_name, at, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), teamId, text, by?.id ?? null, by?.name ?? null, new Date().toISOString(), conversationId);
    }
    return added;
  }

  /**
   * Remove a team, its people and notes. Refused while a product names it,
   * since an unmanaged product always names its team, and while it has an
   * open request, which would wait on a team nobody can raise it with
   * (AFK-14412), while an open Ask names it (AFK-14303), or while a person
   * has an open Ask blocked on it (AFK-14504): the refusal names each.
   * False where it wasn't there. The team's row is held FOR UPDATE before
   * the reads, so a request's or an Ask's filing (`lockTeam`), or a block
   * on it (AFK-14504), either commits first and refuses this, or finds no
   * team (AFK-14415). So does every other write naming the team
   * (AFK-14467): a note, a conversation's filing and what its recording
   * learns, a Guest named or linked, and a raise or an answer (AFK-14665).
   * Once one has committed first, this removes the people, notes, Guest
   * links and pending Guests it wrote; a filed conversation stays, as any
   * filed before a removal does.
   */
  async function removeTeam(id: string): Promise<boolean> {
    return db.transaction(async () => {
      await db.prepare("SELECT id FROM teams WHERE id = ? FOR UPDATE").get(id);
      const why = await removalRefusals(id);
      if (why.length > 0) throw new TeamRefused(why.join(" "));
      await db.prepare("DELETE FROM team_people WHERE team_id = ?").run(id);
      await db.prepare("DELETE FROM team_notes WHERE team_id = ?").run(id);
      // A Guest's link to it, and anyone named for it before their first sign-in, go with it (AFK-14304): a Guest seat stays.
      await db.prepare("DELETE FROM guest_team_links WHERE team_id = ?").run(id);
      await db.prepare("DELETE FROM pending_guests WHERE team_id = ?").run(id);
      return (await db.prepare("DELETE FROM teams WHERE id = ?").run(id)).changes > 0;
    })();
  }

  /**
   * A team for each unmanaged product that runs under none, of the
   * product's own name (suffixed where the client already has a team of
   * that name), with no holder, as the step that made teams did for those
   * made before it: a product the release before made meanwhile. Marked
   * made for its product, so the client's Admins are told. How many it made.
   */
  async function fillUnmanagedTeams(): Promise<number> {
    return db.transaction(async () => {
      const bare = (await db.prepare("SELECT id, name, client_id FROM products WHERE managed = false AND team_id IS NULL").all()) as {
        id: string;
        name: string;
        client_id: string;
      }[];
      for (const p of bare) {
        const name = await freeName(p.client_id, p.name);
        const id = randomUUID();
        await db.prepare("INSERT INTO teams (id, client_id, name, made_for_product_id) VALUES (?, ?, ?, ?)").run(id, p.client_id, name, p.id);
        await db.prepare("UPDATE products SET team_id = ? WHERE id = ?").run(id, p.id);
      }
      return bare.length;
    })();
  }

  function freeName(clientId: string, name: string): Promise<string> {
    return freeTeamNameIn(db, clientId, name);
  }

  /**
   * Claim the teams made for unmanaged products whose client's Admins
   * haven't been told: stamps `told_at` on each before anything is sent, so
   * a crash or a second boot never tells twice. Each client's claimed team
   * names, by client id.
   */
  async function claimTeamsToTell(): Promise<Map<string, string[]>> {
    const rows = (await db
      .prepare(
        `UPDATE teams SET told_at = ? WHERE made_for_product_id IS NOT NULL AND told_at IS NULL
          RETURNING client_id, name`,
      )
      .all(new Date().toISOString())) as { client_id: string; name: string }[];
    const out = new Map<string, string[]>();
    for (const r of rows) (out.get(r.client_id) ?? out.set(r.client_id, []).get(r.client_id)!).push(r.name);
    for (const names of out.values()) names.sort((a, b) => a.localeCompare(b));
    return out;
  }

  return {
    listTeams,
    teamNotes,
    unmanagedOfClient,
    runByOfClient,
    teamOfProduct,
    getTeam,
    teamsByIds,
    teamHeadsByIds,
    teamAt,
    lockTeam,
    createTeam,
    updateTeam,
    setTeamHolder,
    tieTeamProducts,
    addTeamNote,
    learnFromConversation,
    removeTeam,
    fillUnmanagedTeams,
    claimTeamsToTell,
    // Its tidies before a conversation (AFK-14298).
    ...makeTidies(db),
    // A team's requests (AFK-14295), kept on their todos.
    ...requests,
    // Their raises and answers, conversations and stall lines (AFK-14296).
    ...makeTeamItem(db),
    // The Asks that name a team, and how a superseded Ask reads (AFK-14303).
    ...askTeams,
    // Where a person stands on an Ask or a request (AFK-14300).
    ...states,
    // Teams a session proposed (AFK-14771).
    ...proposals,
  };
}

export type Teams = ReturnType<typeof makeTeams>;
