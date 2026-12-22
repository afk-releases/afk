import { newTeamSettled, type InboxItem, type NewTeamOf } from "../domain/activity";
import type { HarnessSession } from "../domain/sessions";
import type { Product } from "../domain/products";
import type { TeamProposal } from "../domain/teams";
import type { Todo } from "../domain/todos";
import { draftLine } from "../team-proposals";
import { listClients } from "../store/bound/clients";
import { todosByIds } from "../store/bound/products";
import { sessionsByIds } from "../store/bound/sessions";
import { getTeamProposal, openTeamProposals, teamNamesIn } from "../store/bound/teams";
import { holderFacts, holderRoleIn } from "../teams";
import { doFrom, fresh, sessionFrom, type InboxReader } from "./shared";

/**
 * Each team a session proposed (AFK-14771, part M of AFK-14150's plan): one
 * New team item a proposal, its client's own, keyed by the proposal and
 * dated by when it was proposed. It lists at All clients and at its client,
 * as any client-owned item does, and never at a product, so a person whose
 * roles are only at the client's products reads none of it. It leaves the
 * Inbox once a person adds it or doesn't, and History says which.
 */

/**
 * What reading the open proposals reads besides them, in a fixed number of
 * statements however many clients they are at: the asking sessions and
 * todos, the clients, every such client's team names at once, and, only
 * where a proposal names a holder, who holds what, once, for each holder's
 * role now.
 */
interface Around {
  sessions: Map<string, HarnessSession>;
  todos: Map<string, Todo>;
  clients: Map<string, string>;
  slugs: Map<string, string>;
  taken: Map<string, Set<string>>;
  holderRole: (p: TeamProposal) => string | null;
}

async function around(proposals: TeamProposal[]): Promise<Around> {
  const clientIds = [...new Set(proposals.map((p) => p.clientId))];
  const named = proposals.some((p) => p.draft.holder);
  const [sessions, todos, clientRows, taken, facts] = await Promise.all([
    sessionsByIds(proposals.map((p) => p.sessionId)),
    todosByIds(proposals.flatMap((p) => p.todoId ?? [])),
    listClients(),
    teamNamesIn(clientIds),
    named ? holderFacts() : null,
  ]);
  const clients = new Map(clientRows.map((c) => [c.id, c.name]));
  const holderRole = (p: TeamProposal) => (facts && p.draft.holder ? holderRoleIn(facts, p.clientId, clients.get(p.clientId) ?? "", p.draft.holder.id) : null);
  return { sessions, todos, clients, slugs: new Map(clientRows.map((c) => [c.id, c.slug])), taken, holderRole };
}

async function newTeamItems(products: Product[]): Promise<InboxItem[]> {
  const open = await openTeamProposals();
  if (open.length === 0) return [];
  const facts = await around(open);
  return open.flatMap((p) => (facts.clients.has(p.clientId) ? [newTeamItem(p, products, facts)] : []));
}

/** Who proposed it, as From names a session: a Do by its todo's ref, anything else by its job and ref. */
function fromOf(p: TeamProposal, products: Product[], facts: Pick<Around, "sessions" | "todos" | "clients">): { from: InboxItem["from"]; ref: string } {
  const place = products.find((x) => x.id === p.productId)?.name ?? facts.clients.get(p.clientId) ?? "";
  const todo = p.todoId ? facts.todos.get(p.todoId) : undefined;
  if (todo) return { from: doFrom(todo.ref, place), ref: todo.ref };
  const session = facts.sessions.get(p.sessionId);
  if (!session) return { from: { lead: place, trail: null }, ref: "a session" };
  return { from: sessionFrom(session, place), ref: session.ref ?? session.title };
}

function newTeamItem(p: TeamProposal, products: Product[], facts: Around): InboxItem {
  const { from, ref } = fromOf(p, products, facts);
  return {
    ...fresh(),
    key: `new_team:${p.id}`,
    kind: "new_team",
    ref,
    title: p.draft.name,
    product: null,
    client: { id: p.clientId, name: facts.clients.get(p.clientId) ?? "" },
    from,
    subject: p.draft.name,
    snippet: draftLine(p.draft),
    at: p.createdAt,
    newTeam: newTeamOf(p, ref, facts),
  };
}

/** What the item's pane draws of a proposal: the draft, the holder's role now, the document, and whether its name is taken now. */
function newTeamOf(p: TeamProposal, by: string, facts: Around): NewTeamOf {
  const doc = p.draft.source.doc;
  return {
    id: p.id,
    sessionId: p.sessionId,
    todoId: p.todoId,
    productId: p.productId,
    clientSlug: facts.slugs.get(p.clientId) ?? "",
    draft: p.draft,
    holderRole: facts.holderRole(p),
    doc: doc ? { id: doc.id, title: doc.title, owner: doc.owner } : null,
    by,
    taken: p.state === "open" && (facts.taken.get(p.clientId)?.has(p.draft.name.trim().toLowerCase()) ?? false),
    state: p.state,
    teamId: p.teamId,
    changes: p.changes,
    reason: p.reason,
  };
}

/** Teams sessions proposed (AFK-14771), and how each settled. */
export const newTeamReader: InboxReader = {
  open: (ctx) => newTeamItems(ctx.products),
  settled: {
    key: "new_team",
    row: async (row, id, base, ctx) => {
      const p = await getTeamProposal(id);
      if (!p || p.state === "open") return null;
      const facts = await around([p]);
      if (!facts.clients.has(p.clientId)) return null;
      const products = [...ctx.productOf.values()].map((x) => ({ id: x.id, name: x.name })) as Product[];
      return { ...base, ...newTeamItem(p, products, facts), unread: false, at: row.arrivedAt, settled: newTeamSettled(p) };
    },
  },
};
