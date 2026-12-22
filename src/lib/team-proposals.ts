import type { Actor, RoleScope } from "./domain/jobs";
import type { TeamDraft, TeamPerson } from "./domain/teams";
import type { TeamSpec } from "./question-types";

/**
 * Proposing a team (AFK-14771, part M of AFK-14150's plan). A session never
 * adds a team, but `ask_questions`' `teams` proposes one: each is stored as
 * a New team item in the Inbox, addressed to the asking session's owner
 * where they steer at its client and otherwise to the client's Admins, as
 * an Ask is (AFK-13838). Anyone who steers at the client adds it, as
 * proposed or changed through the Add a team dialog (`POST
 * /api/clients/<id>/teams` with the proposal's id), or doesn't add it, with
 * an optional reason. The asking session's transcript shows each proposal
 * stored and how it settled, and the session hears the settling where it is
 * live, or at its revive where it is a parked Do; nothing revives a session
 * only to hear it (AFK-14150's answer). A refused add settles nothing and
 * tells nothing.
 */

/** The event each stored proposal writes on the asking session, which its transcript draws as a line. */
export const TEAM_PROPOSED_EVENT = "team_proposed";


/** The doc a proposal says it read, and whose tree holds it, so a reader who can't open it reads its title alone. */
export interface ProposalDoc {
  id: string;
  title: string;
  owner: RoleScope;
}

/** A refusal of a `teams` call, in words the session reads; nothing of the call was stored. */
export class ProposalRefused extends Error {}

/** A person's name or role that carries a way to reach them: an email address or a phone number. */
const CONTACT = /[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d\s().-]{6,}\d/;

/**
 * The people a draft names, each by name and role alone (AFK-14765): one
 * that carries an email address or a phone number is refused, since afk
 * never contacts a team's people.
 */
export function draftPeople(name: string, people: readonly { name: string; role?: string }[]): TeamPerson[] {
  return people.map((p) => {
    const person = { name: p.name.trim(), role: (p.role ?? "").trim() };
    if (CONTACT.test(person.name) || CONTACT.test(person.role)) {
      throw new ProposalRefused(`${name}'s person ${person.name} carries an email address or a phone number: a team keeps its people by name and role only, since afk never contacts them. Nothing was stored`);
    }
    return person;
  });
}

/** Whom a holder name names among those who may hold a team at the client: one person, or the refusal saying why not. */
export async function holderNamed(name: string, clientId: string, clientName: string, team: string): Promise<Actor> {
  const { holderCandidates } = await import("./teams");
  const want = name.trim().toLowerCase();
  const matching = (await holderCandidates(clientId, clientName)).filter((c) => c.name.trim().toLowerCase() === want);
  if (matching.length === 1) return { id: matching[0].id, name: matching[0].name };
  if (matching.length > 1) {
    throw new ProposalRefused(`${matching.length} people with a role under ${clientName} are called ${name.trim()}, so ${team}'s holder can't be told apart: propose it with holder null, and whoever adds it names one. Nothing was stored`);
  }
  const { listPendingGuests } = await import("./store/bound/roles");
  const pending = (await listPendingGuests()).some((g) => g.clientId === clientId && g.name.trim().toLowerCase() === want);
  if (pending) {
    throw new ProposalRefused(`${name.trim()} is named at ${clientName} but hasn't signed in to afk yet, and a proposal names as holder only someone with a role under ${clientName}: propose ${team} with holder null, and an Admin names them when adding it. Nothing was stored`);
  }
  throw new ProposalRefused(`Nobody called ${name.trim()} holds a role at ${clientName} or at any of its products, so can't hold ${team}: name someone who does, as the briefing's Who's who names them, or propose it with holder null. Nothing was stored`);
}

/** The document a proposal says it read: one the session reads, in the tree of the client or of one of its products. */
async function sourceDoc(docId: string, sessionId: string, clientId: string, clientName: string): Promise<ProposalDoc> {
  const [{ getDoc }, { callerFor, placeOfRow, requireRead }, { listProductNames }] = await Promise.all([import("./store/bound/docs"), import("./reach"), import("./store/bound/products")]);
  const doc = await getDoc(docId);
  if (!doc) throw new ProposalRefused(`there is no document ${docId}: name the one you read it in by its id, as list_docs gives it, or leave doc_id out. Nothing was stored`);
  await requireRead(await callerFor(sessionId), await placeOfRow(doc), { what: `Read document "${doc.title}"` }, doc.id);
  if (doc.clientId === clientId) return { id: doc.id, title: doc.title, owner: { kind: "client", id: clientId } };
  if (doc.productId && (await listProductNames()).some((p) => p.id === doc.productId && p.clientId === clientId)) {
    return { id: doc.id, title: doc.title, owner: { kind: "product", id: doc.productId } };
  }
  throw new ProposalRefused(`"${doc.title}" isn't in ${clientName}'s documents or a document of one of its products, so it can't be where you read one of its teams: name such a document, or leave doc_id out. Nothing was stored`);
}

/** The asking session's place: its client, and its product and todo where it has them. */
interface Asker {
  sessionId: string;
  ref: string | null;
  client: { id: string; name: string };
  productId: string | null;
  todoId: string | null;
  owner: Actor | null;
}

async function askerOf(sessionId: string): Promise<Asker> {
  const [{ getSession }, { getTodo }, { scopeOfSession }, { ownerOfSession }] = await Promise.all([import("./store/bound/sessions"), import("./store/bound/products"), import("./scope-of"), import("./owners")]);
  const record = await getSession(sessionId);
  const client = await clientOf(sessionId);
  if (!record || !client) throw new ProposalRefused("this session works for no client, so there is nobody to add a team for. Nothing was stored");
  const todo = record.altitude === "todo" ? await getTodo(record.attachId) : null;
  const scope = await scopeOfSession(sessionId);
  return { sessionId, ref: todo?.ref ?? record.ref ?? null, client, productId: scope?.kind === "product" ? scope.id : null, todoId: todo?.id ?? null, owner: await ownerOfSession(record) };
}

/** The client a session works for, by id and name; null where it works for none. */
async function clientOf(sessionId: string): Promise<{ id: string; name: string } | null> {
  const [{ clientOfSession }, { getClient }] = await Promise.all([import("./scope-of"), import("./store/bound/clients")]);
  const id = await clientOfSession(sessionId);
  const client = id ? await getClient(id) : null;
  return client ? { id: client.id, name: client.name } : null;
}

/**
 * Who a proposal waits on, by name, as the transcript and the tool say it:
 * the asker's owner where they steer at the client, and otherwise the
 * client's Admins (`addressOf`'s `new_team`).
 */
async function waitsIn(owner: Actor | null, client: { id: string; name: string }): Promise<string> {
  const [{ loadRoleWorld }, { canActOn }] = await Promise.all([import("./roles"), import("./owners")]);
  const world = await loadRoleWorld();
  if (owner && canActOn(world, owner.id, { kind: "steer", scope: { kind: "client", id: client.id } })) return `${owner.name}'s Inbox`;
  return `the Inbox of ${client.name}'s Admins`;
}

/**
 * Store each team a session proposes, refusing the whole call where one is
 * wrong, so nothing is half stored: a name already a team of the client or
 * already proposed and waiting, a holder nobody under the client holds, a
 * person with a way to reach them, or a document the session can't read or
 * that isn't the client's. Each stored one writes `team_proposed` on the
 * session. What the tool hands back.
 */
export async function proposeTeams(sessionId: string, specs: readonly TeamSpec[]): Promise<string> {
  const asker = await askerOf(sessionId);
  const { listTeams, proposeTeams: store } = await import("./store/bound/teams");
  const names = { teams: new Set((await listTeams(asker.client.id)).map((t) => t.name.trim().toLowerCase())), call: new Set<string>() };
  const drafts: TeamDraft[] = [];
  for (const spec of specs) drafts.push(await draftOf(spec, asker, names));
  const made = await store(drafts.map((draft) => ({ clientId: asker.client.id, sessionId, todoId: asker.todoId, productId: asker.productId, draft })));
  const where = await waitsIn(asker.owner, asker.client);
  const { appendEvent } = await import("./session-events");
  for (const p of made) await appendEvent(sessionId, TEAM_PROPOSED_EVENT, { proposalId: p.id, name: p.draft.name, waitsIn: where });
  return proposedWords(made.map((p) => p.draft.name), asker.client.name, where);
}

/**
 * One team of a call as it will be stored, or the refusal of the whole
 * call: a name proposed twice in it (`names.call` gathers the call's names
 * as it goes), the client's already (`names.teams`) or waiting on a press, a
 * holder nobody under the client is, a person who can be reached, or a
 * document that isn't the client's.
 */
async function draftOf(spec: TeamSpec, asker: Asker, names: { teams: Set<string>; call: Set<string> }): Promise<TeamDraft> {
  const { openTeamProposalNamed } = await import("./store/bound/teams");
  const name = spec.name.trim();
  const key = name.toLowerCase();
  const client = asker.client;
  if (names.call.has(key)) throw new ProposalRefused(`${name} is proposed twice in this call: propose each team once. Nothing was stored`);
  names.call.add(key);
  if (names.teams.has(key)) throw new ProposalRefused(`${client.name} already has a team named ${name}: read_teams reads it as it stands, so propose only a team it lacks. Nothing was stored`);
  if (await openTeamProposalNamed(client.id, name)) throw new ProposalRefused(`${name} is already proposed at ${client.name} and waits on a person's press: propose it once. Nothing was stored`);
  const holder = spec.holder ? await holderNamed(spec.holder, client.id, client.name, name) : null;
  const doc = spec.source.doc_id ? await sourceDoc(spec.source.doc_id, asker.sessionId, client.id, client.name) : null;
  return { name, people: draftPeople(name, spec.people), holder, source: { where: spec.source.where.trim(), doc } };
}

/** What the tool hands back once the call's teams are stored, and where they wait. */
function proposedWords(names: string[], client: string, where: string): string {
  const one = names.length === 1;
  return `Proposed ${one ? "a team" : `${names.length} teams`} at ${client}: ${names.join(", ")}. ${one ? "It waits" : "Each waits"} in ${where} as a New team item, for anyone who steers at ${client} to add as proposed, add as changed, or not add. You are told which where you are still at work, and a refused add tells you nothing. Never add a team yourself, and propose none of these again.`;
}

/** A proposal's people and holder as one line: the row's snippet and the transcript's quote. */
export function draftLine(draft: Pick<TeamDraft, "people" | "holder">): string {
  const people = draft.people.map((p) => (p.role ? `${p.name}, ${p.role}` : p.name));
  return [...people, draft.holder ? `held by ${draft.holder.name}` : "no holder yet"].join(" · ");
}
