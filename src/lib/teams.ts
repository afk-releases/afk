import { isLiveStatus } from "./domain/sessions";
import { TEAM_CONVERSATIONS_SHOWN, TEAM_NOTES_SHOWN, type HolderCandidate, type Team, type TeamChoices, type TeamConversation, type TeamSeat, type TeamPayload, type TeamRecordView, type TeamsPayload } from "./domain/teams";
import { may, ROLE_NAME, seesProduct, type Sight } from "./sight";
import type { ClockSpec } from "./clock";
import type { RoleWorld } from "./roles";
import type { RoleScope } from "./domain/jobs";
import type { StoredTeam } from "./store/teams";

/**
 * A client's teams (AFK-14294), between the store and the routes: a stored
 * team as one reader sees it, who may hold a team, and telling a client's
 * Admins of the teams afk made. What a write's body says is `team-input.ts`'s.
 */

/** Each product's accepted Working agreement, by product id, or null where it has none. */
type Agreements = Map<string, { docId: string; acceptedAt: string | null } | null>;

/**
 * A team as its whole answer holds it, before a reader's cut: every product
 * it runs open, with its Working agreement where read, and where `holds` is
 * given, whether its holder still holds a role under its client (AFK-14780).
 */
export function wholeTeam(team: StoredTeam, agreements?: Agreements, holds?: (personId: string, clientId: string) => boolean): Team {
  const lapsed = holds && team.holder && !holds(team.holder.id, team.clientId);
  return { ...team, ...(lapsed ? { holderHoldsNoRole: true as const } : {}), products: team.products.map((p) => ({ ...p, opens: true, ...(agreements ? { agreement: agreements.get(p.id) ?? null } : {}) })) };
}

/**
 * A team as one reader sees it: each product it runs opens, with its
 * Working agreement, only where a role of theirs reaches the product, and is
 * its name alone otherwise, with no id or slug to open it by, since holding
 * a team reaches none of its products. Where the client keeps its products
 * apart, those are counted rather than named.
 */
export function teamFor<T extends Team>(team: T, sight: Sight, apart: boolean): T {
  const products = team.products.map((p) => (p.id !== null && seesProduct(sight, p.id) ? p : { id: null, name: p.name, slug: null, opens: false }));
  return apart ? { ...team, ...apartFrom(products) } : { ...team, products };
}

/** A client that keeps its products apart names none to a reader who can't open it, and counts them (AFK-1131's count). */
function apartFrom(products: Team["products"]): Pick<Team, "products" | "hiddenProducts"> {
  const shown = products.filter((p) => p.opens);
  const hidden = products.length - shown.length;
  return hidden > 0 ? { products: shown, hiddenProducts: hidden } : { products: shown };
}

/** The Working agreement of each product the teams run, one read a product. */
async function agreementsOf(teams: StoredTeam[]): Promise<Agreements> {
  const { signedDocFor } = await import("./store/bound/docs");
  const ids = [...new Set(teams.flatMap((t) => t.products.map((p) => p.id)))];
  return new Map(
    await Promise.all(
      ids.map(async (id) => {
        const doc = await signedDocFor(id, "ops_manager");
        return [id, doc ? { docId: doc.id, acceptedAt: doc.acceptedAt } : null] as const;
      }),
    ),
  );
}

/** A client as a team's answers name it, and whether it keeps its products apart. */
type ClientOf = { id: string; slug: string; name: string; productsApart: boolean };

/**
 * The Teams page's whole answer (AFK-14294), remembered once for every
 * reader and cut for each (`teamsCut`): each team with its people, holder,
 * the products it runs and its next conversation, never its notes or the
 * products' Working agreements, which the list doesn't draw.
 */
export async function teamsPayload(client: ClientOf): Promise<TeamsPayload> {
  const [{ listTeams }, { keptRoleWorld, holdsUnder }] = await Promise.all([import("./store/bound/teams"), import("./roles")]);
  const [stored, world] = await Promise.all([listTeams(client.id), keptRoleWorld()]);
  const teams = stored.map((t) => wholeTeam(t, undefined, (id, at) => holdsUnder(world, id, at)));
  return { client: { id: client.id, slug: client.slug, name: client.name }, teams, apart: client.productsApart, steers: true, admin: true };
}

/** The Teams page cut for one reader: what they may do at the client, and each team's products as they see them. */
export function teamsCut(body: TeamsPayload, sight: Sight): TeamsPayload {
  const at = { kind: "client" as const, id: body.client.id };
  return { ...body, steers: may(sight, "steer", at), admin: may(sight, "admin", at), teams: body.teams.map((t) => teamFor(t, sight, body.apart)) };
}

/** A team's record as its answers carry it: the team, its products' Working agreements, and a page of its notes, the newest or those before the note `before`. */
export async function teamRecord(team: StoredTeam, before: string | null = null): Promise<TeamRecordView> {
  const [{ teamNotes, teamConversations }, { keptRoleWorld, holdsUnder }] = await Promise.all([import("./store/bound/teams"), import("./roles")]);
  // One role world a look, the one the gate keeps (AFK-3913): the seats and the holder's flag both read it.
  const world = await keptRoleWorld();
  const [agreements, page, conversations, seats] = await Promise.all([agreementsOf([team]), teamNotes(team.id, TEAM_NOTES_SHOWN, before), teamConversations(team.id, TEAM_CONVERSATIONS_SHOWN), teamSeats(team, world)]);
  return { ...wholeTeam(team, agreements, (id, at) => holdsUnder(world, id, at)), notes: page.notes, notesOlder: page.older, conversations: await readStates(conversations), seats };
}

/**
 * Each filed conversation's reading as a reader sees it (AFK-14297): one
 * not read yet whose reader is still live reads `reading`, and one whose
 * reader has ended, or never started, `not_read`, with Read it again. The
 * reader's id stays on the server.
 */
export async function readStates(conversations: (TeamConversation & { readerSessionId?: string | null })[]): Promise<TeamConversation[]> {
  const live = await liveReaders(conversations.filter((c) => c.read === "reading").map((c) => c.readerSessionId));
  return conversations.map(({ readerSessionId, ...c }) => {
    if (c.read !== "reading") return c;
    return { ...c, read: readerSessionId && live.has(readerSessionId) ? "reading" : "not_read" };
  });
}

/** Which of these conversations' readers are still live, by session id; none read where none is named. */
export async function liveReaders(ids: readonly (string | null | undefined)[]): Promise<Set<string>> {
  const readers = ids.filter((id): id is string => !!id);
  if (readers.length === 0) return new Set();
  const { sessionsByIds } = await import("./store/bound/sessions");
  const live = await sessionsByIds(readers);
  return new Set(readers.filter((id) => { const s = live.get(id); return !!s && isLiveStatus(s.status); }));
}

/**
 * A team's Guest seats (AFK-14304): each person who belongs to it as a
 * Guest at its client, then each entry an Admin made for it before a first
 * sign-in, by name alone.
 */
export async function teamSeats(team: Pick<StoredTeam, "id" | "clientId">, world: RoleWorld): Promise<TeamSeat[]> {
  const [{ teamGuests }, { pendingGuestsOfTeams }, { listPeople }] = await Promise.all([import("./roles"), import("./store/bound/roles"), import("./store/bound/people")]);
  const [pending, people] = await Promise.all([pendingGuestsOfTeams([team.id]), listPeople()]);
  const names = new Map(people.map((p) => [p.id, p.name]));
  const guests = new Set(teamGuests(world, team));
  const linked = (world.guestLinks ?? []).filter((l) => l.teamId === team.id && guests.has(l.personId));
  return [
    ...linked.map((l) => ({ name: names.get(l.personId) ?? "Someone", rowName: l.rowName, personId: l.personId, pendingId: null, asHolder: false })),
    ...pending.map((e) => ({ name: e.name, rowName: e.rowName, personId: null, pendingId: e.id, asHolder: e.asHolder })),
  ];
}

/** A team's record's whole answer, remembered once for every reader and cut for each (`recordCut`). */
export async function recordPayload(team: StoredTeam, client: ClientOf, before: string | null): Promise<TeamPayload> {
  return { client: { id: client.id, slug: client.slug, name: client.name }, team: await teamRecord(team, before), apart: client.productsApart, steers: true, admin: true, edits: true, holds: false, readsDocs: true };
}

/** A team's record cut for one reader: what they may do, whether they hold it, and its products as they see them. */
export function recordCut(body: TeamPayload, sight: Sight, personId: string | null): TeamPayload {
  const at = { kind: "client" as const, id: body.client.id };
  const steers = may(sight, "steer", at);
  const holds = body.team.holder !== null && body.team.holder.id === personId;
  return { ...body, steers, admin: may(sight, "admin", at), holds, edits: steers || holds, readsDocs: may(sight, "read", at), team: { ...teamFor(body.team, sight, body.apart), ...conversationsFor(body.team, sight, body.apart) } };
}

/**
 * A record's conversations as one reader sees them (AFK-14296): where the
 * client keeps its products apart, what each gave on a request of a product
 * the reader can't open is left out, as the item leaves those requests out.
 * A filed one's transcript (AFK-14297) is named only to a reader who opens
 * the client's documents, and is null for anyone else.
 */
function conversationsFor(team: TeamRecordView, sight: Sight, apart: boolean): Pick<TeamRecordView, "conversations"> {
  if (!team.conversations) return {};
  const readsDocs = may(sight, "read", { kind: "client", id: team.clientId });
  return {
    conversations: team.conversations.map((c) => ({
      ...c,
      ...(readsDocs || !c.transcriptDocId ? {} : { transcriptDocId: null }),
      ...(apart ? { gave: c.gave.filter((g) => seesProduct(sight, g.productId)) } : {}),
    })),
  };
}

/** A team as a write's answer carries it to the person who pressed: its record, cut for them. */
export async function writtenRecord(team: StoredTeam, sight: Sight): Promise<TeamRecordView> {
  const { getClient } = await import("./store/bound/clients");
  const apart = (await getClient(team.clientId))?.productsApart === true;
  const record = await teamRecord(team);
  return { ...teamFor(record, sight, apart), ...conversationsFor(record, sight, apart) };
}

/**
 * What `holderCandidates` reads (AFK-14771): who holds a role, read from the
 * role world, everyone, and every product's name and client. Read once, it
 * serves any number of clients with no statement more.
 */
export interface HolderFacts {
  people: { id: string; name: string }[];
  products: { id: string; name: string; clientId: string }[];
  /** The role a person holds at a scope, the nearest first, as the role world reads it; null for none. */
  roleAt: (personId: string, at: RoleScope) => { role: keyof typeof ROLE_NAME; scope: RoleScope } | null;
  /** Whether a person holds any role, and isn't a fixture identity such as Proof session. */
  holds: (personId: string) => boolean;
}

/** Read what `holderCandidates` reads, once. */
export async function holderFacts(): Promise<HolderFacts> {
  const [{ loadRoleWorld, roleAt, isFixtureIdentity }, { peopleOf }, { listPeople }, { listProductNames }] = await Promise.all([
    import("./roles"),
    import("./owners"),
    import("./store/bound/people"),
    import("./store/bound/products"),
  ]);
  const [world, people, products] = await Promise.all([loadRoleWorld(), listPeople(), listProductNames()]);
  const ids = new Set(peopleOf(world));
  return { people, products, roleAt: (id, at) => roleAt(world, id, at), holds: (id) => ids.has(id) && !isFixtureIdentity(world, id) };
}

/**
 * The people who may hold a client's team (AFK-14294, Laurence's answer 2):
 * whoever holds a role at the client, or at any of its products, each with
 * the nearest such role. Never Proof session, a fixture identity, which
 * holds no relationship.
 */
export async function holderCandidates(clientId: string, clientName: string): Promise<HolderCandidate[]> {
  return candidatesIn(await holderFacts(), clientId, clientName);
}

/** `holderCandidates` from facts already read, which reads nothing more (AFK-14771). */
export function candidatesIn(facts: HolderFacts, clientId: string, clientName: string): HolderCandidate[] {
  return facts.people.flatMap((person) => {
    const role = holderRoleIn(facts, clientId, clientName, person.id);
    return role ? [{ id: person.id, name: person.name, role }] : [];
  });
}

/**
 * The role that lets a person hold a client's team, as Add a team lists
 * it ("Member at acme-shop", "Admin at Acme Ltd"), or null where none does:
 * no role at the client or any of its products, or a fixture identity.
 */
export function holderRoleIn(facts: HolderFacts, clientId: string, clientName: string, personId: string): string | null {
  if (!facts.holds(personId)) return null;
  const atClient = facts.roleAt(personId, { kind: "client", id: clientId });
  if (atClient) return `${ROLE_NAME[atClient.role]} at ${atClient.scope.kind === "all" ? "All clients" : clientName}`;
  const own = facts.products.filter((p) => p.clientId === clientId);
  const atProduct = own.map((p) => ({ p, held: facts.roleAt(personId, { kind: "product", id: p.id }) })).find((x) => x.held);
  return atProduct?.held ? `${ROLE_NAME[atProduct.held.role]} at ${atProduct.p.name}` : null;
}

/** Whether a person may hold a client's team: one of `holderCandidates`, or, where an Admin names them, one of `guestCandidates` (AFK-14304). */
export async function mayHold(clientId: string, personId: string, admin = false): Promise<boolean> {
  if ((await holderCandidates(clientId, "")).some((c) => c.id === personId)) return true;
  return admin && (await guestCandidates(clientId, "")).some((c) => c.id === personId);
}

/**
 * Who holds Guest at a client and no role that reaches it (AFK-14304): those
 * an Admin alone may name as a team's holder, or link to a team's person
 * row, each as "Guest at ⟨client⟩".
 */
export async function guestCandidates(clientId: string, clientName: string): Promise<HolderCandidate[]> {
  const [{ loadRoleWorld, isGuestAt, roleAt }, { listPeople }] = await Promise.all([import("./roles"), import("./store/bound/people")]);
  const [world, people] = await Promise.all([loadRoleWorld(), listPeople()]);
  return people
    .filter((p) => isGuestAt(world, p.id, clientId) && !roleAt(world, p.id, { kind: "client", id: clientId }))
    .map((p) => ({ id: p.id, name: p.name, role: `Guest at ${clientName}` }));
}

/** Telling a client's Admins of the teams afk made, an hour apart, its first a minute after boot: idempotent, so a tick after the first finds nothing. */
export const teamsMadeClock: ClockSpec = { name: "teams made", everyMs: 60 * 60_000, first: 60_000, on: "both", tick: tellTeamsMade };

/**
 * Tell each client's Admins, once, of the teams afk made for its unmanaged
 * products (AFK-14294): a team for any unmanaged product with none, then
 * one push a client. Each team is claimed told before the push goes, so a
 * crash or a second boot never tells twice. Idempotent: a boot after finds
 * nothing to claim.
 */
export async function tellTeamsMade(): Promise<number> {
  const { claimTeamsToTell, fillUnmanagedTeams } = await import("./store/bound/teams");
  const { listClients } = await import("./store/bound/clients");
  const { notifyTeamsMade } = await import("./push");
  await fillUnmanagedTeams();
  const claimed = await claimTeamsToTell();
  if (claimed.size === 0) return 0;
  const clients = await listClients();
  for (const [clientId, names] of claimed) {
    const client = clients.find((c) => c.id === clientId);
    if (client) await notifyTeamsMade(client, names);
  }
  return claimed.size;
}


/** What a dialog chooses from (AFK-14294), read as it opens: who may hold a team, and, to an Admin of the client, its unmanaged products. */
export async function teamChoices(clientId: string, clientName: string, admin: boolean): Promise<TeamChoices> {
  const candidates = await holderCandidates(clientId, clientName);
  if (!admin) return { candidates };
  const [{ unmanagedOfClient }, { loadRoleWorld }] = await Promise.all([import("./store/bound/teams"), import("./roles")]);
  const [unmanaged, guests, world] = await Promise.all([unmanagedOfClient(clientId), guestCandidates(clientId, clientName), loadRoleWorld()]);
  // A Guest seat for someone not in afk yet, an Admin's alone, and never under Roles from ⟨provider⟩ only (AFK-14304).
  return { candidates, unmanaged, guests, namesPending: world.hub && !world.providerOnly };
}
