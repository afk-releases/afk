import { listClients } from "./store/bound/clients";
import { designsDrawnBy } from "./store/bound/designs";
import { docsTouchedBy } from "./store/bound/docs";
import { epicsCreatedBy, epicsByIds } from "./store/bound/epics";
import { listProductNames, productsCreatedBy, todosByIds, todosFiledBy, epicMemberCounts } from "./store/bound/products";
import { sessionsByIds, sessionCellSized } from "./store/bound/sessions";
import { epicHref } from "./session-where";
import { epicSummariesFor, yieldRowsFor } from "./todo-maps";
import { docOwnerHref } from "./doc-href";
import { spendFigure } from "./spend-figure";
import { designCardsOf } from "./design-cards";
import { scopeOfOwnerIn } from "./scope-of";
import type { Client } from "./domain/clients";
import type { DocMeta } from "./domain/documents";
import type { ProductName } from "./domain/products";
import type { DocWhere, ExplorationDetails, YieldEpicGroup } from "./domain/route-contracts";
import type { Epic, ListedTodo, Todo, TodoEpic } from "./domain/todos";

/**
 * The read behind an exploration's details pane (AFK-231): its yield as each
 * row stands now, the documents it wrote, edited or moved (AFK-233) with its
 * own drafts first (AFK-234). Every part is
 * attributed on the row a session wrote, so like `explorationsFor` this is an
 * assembly and not a table.
 *
 * A session that is not an exploration answers the same question — a todo's
 * session can file todos too — so nothing here asks which kind it is.
 */
export async function explorationDetailsFor(sessionId: string): Promise<ExplorationDetails> {
  // Every read that needs only the session starts at once (AFK-6307, rule
  // 2.18), and each other read waits only on the answers it uses: a look
  // pays the store's queue and the leader's thread once per link of its
  // longest chain, three links where the pane's reads in turn made twelve.
  const touchesAndDrawn = Promise.all([docsTouchedBy(sessionId), designsDrawnBy(sessionId)]);
  const productsRead = listProductNames().then((ps) => new Map(ps.map((p) => [p.id, p])));
  const clientsRead = listClients().then((cs) => new Map(cs.map((c) => [c.id, c])));
  const epicsRead = epicsCreatedBy([sessionId]).then((by) => by[sessionId] ?? []);
  const filedRead = todosFiledBy([sessionId]).then((by) => by[sessionId] ?? []);
  const createdRead = productsCreatedBy([sessionId]).then((by) => by[sessionId] ?? []);
  const nameOf = async (productId: string) => (await productsRead).get(productId)?.name ?? "";
  // Every owner its documents and designs name, read once for all of them
  // (AFK-2242): their sessions, then the todos they and those sessions are on.
  const ownedRead = touchesAndDrawn.then(async ([touches, drawn]) => {
    const owners = [...touches.map((t) => t.doc), ...drawn];
    const sessions = await sessionsByIds(owners.flatMap((o) => (o.sessionId ? [o.sessionId] : [])));
    const todos = await todosByIds([
      ...owners.flatMap((o) => (o.todoId ? [o.todoId] : [])),
      ...[...sessions.values()].flatMap((s) => (s.altitude === "client" || s.altitude === "product" ? [] : [s.attachId])),
    ]);
    return { sessions, todos };
  });
  const cardsRead = touchesAndDrawn.then(([, drawn]) => designCardsOf(drawn.map((d) => d.id)));
  const countsRead = epicsRead.then((epics) => epicMemberCounts(epics.map((e) => e.id)));
  const rowsRead = filedRead.then((filed) => yieldRowsFor(filed, nameOf));
  const groupsRead = Promise.all([epicsRead, filedRead]).then(([epics, filed]) => yieldGroupsFor(epics, filed));
  const [[touches, drawn], products, clients, epics, created, spend, asks, owned, cards, counts, todos, groups] = await Promise.all([
    touchesAndDrawn,
    productsRead,
    clientsRead,
    epicsRead,
    createdRead,
    // Its own turns, the ones it ran on its todos' behalf included — each is a
    // revived session's turn on its own row — and nothing a todo it filed
    // cost. Read off the ledger, which is what keeps this half off the events.
    spendFigure({ sessionId }),
    // What its cell was last asked to give it, where it places by Kubernetes (AFK-2625).
    sessionCellSized(sessionId),
    ownedRead,
    cardsRead,
    countsRead,
    rowsRead,
    groupsRead,
  ]);
  const rows = { ...owned, products, clients };
  const metas = new Map(drawn.map((d) => [d.id, d]));
  return {
    created,
    epics: epics.map((epic) => ({
      ref: epic.ref,
      title: epic.title,
      productId: epic.productId,
      label: epic.label,
      colour: epic.colour,
      href: epicHref(epic.ref),
      members: counts[epic.id]?.members ?? 0,
      done: counts[epic.id]?.done ?? 0,
      acceptance: epic.acceptance,
    })),
    todos,
    groups,
    // What it keeps of its own leads, drafts, then plans, then records: a
    // draft is what it is still working on, a plan is what its todos are
    // worked from (AFK-1318), a record is what it finished (AFK-100), and the
    // rest keep the order they were first touched in.
    documents: touches
      .map((touch) => ({
        ...touch,
        where: whereOf(touch.doc, rows, sessionId),
        href: docOwnerHref(touch.doc, ownerSlug(touch.doc, rows)),
        scope: scopeOfOwnerIn(touch.doc, rows),
      }))
      .sort((a, b) => ownRank(b.where) - ownRank(a.where)),
    spend,
    asks,
    // A design it still holds reads draft or plan (AFK-1318); one since moved
    // to the work it filed reads as that work's. One with no version is left out.
    designs: cards.map((card) => {
      const meta = metas.get(card.id)!;
      const kept = meta.sessionId === sessionId ? (meta.plan ? "plan" as const : "draft" as const) : undefined;
      return { ...card, ...(kept ? { kept } : {}), scope: scopeOfOwnerIn(meta, rows) };
    }),
  };
}

/** The owners a session's documents and designs name, each read once for all of them. */
type OwnerRows = {
  products: Map<string, ProductName>;
  clients: Map<string, Client>;
  todos: Map<string, Todo>;
  sessions: Map<string, { altitude: string; attachId: string }>;
};

/**
 * The yield's epic blocks (AFK-1592): every epic it created, then every
 * other epic a todo it filed sits in, in the order its todos first met them.
 * Since epics became labels any session sets (AFK-1314), most of what an
 * exploration files lands in an epic another one made, so the blocks are
 * read off the todos, not off who made the epic.
 */
async function yieldGroupsFor(created: Epic[], filed: ListedTodo[]): Promise<YieldEpicGroup[]> {
  const own = new Set(created.map((e) => e.id));
  const met = [...new Set(filed.flatMap((t) => (t.epicId && !own.has(t.epicId) ? [t.epicId] : [])))];
  const others = await epicsByIds(met);
  const order = [...created, ...met.flatMap((id) => others.get(id) ?? [])];
  const progress = new Map((await epicSummariesFor(order)).map((s) => [s.id, s.progress]));
  return order.map((epic) => {
    const p = progress.get(epic.id) ?? { members: 0, open: 0, done: 0, inFlight: 0 };
    const pill: TodoEpic = {
      ref: epic.ref,
      title: epic.title,
      productId: epic.productId,
      label: epic.label,
      colour: epic.colour,
      href: epicHref(epic.ref),
      members: p.members,
      done: p.done,
      acceptance: epic.acceptance,
    };
    return {
      epic: pill,
      progress: p,
      created: own.has(epic.id),
      filed: filed.filter((t) => t.epicId === epic.id).map((t) => t.ref),
    };
  });
}

/** A product's or a client's slug, which its Docs is named by (AFK-834); null for any other owner. */
function ownerSlug(doc: DocMeta, rows: OwnerRows): string | null {
  if (doc.productId) return rows.products.get(doc.productId)?.slug ?? null;
  if (doc.clientId) return rows.clients.get(doc.clientId)?.slug ?? null;
  return null;
}

/** Where a document lives, named as a row says it — a ref, or a tree's name. */
function whereOf(doc: DocMeta, rows: OwnerRows, sessionId: string): DocWhere {
  if (doc.todoId) return { kind: "todo", ref: rows.todos.get(doc.todoId)?.ref ?? "" };
  if (doc.productId) return { kind: "product", name: rows.products.get(doc.productId)?.name ?? "" };
  if (doc.clientId) return { kind: "client", name: rows.clients.get(doc.clientId)?.name ?? "" };
  return { kind: "session", own: doc.sessionId === sessionId, record: doc.record, plan: doc.plan };
}

/** 3 for this session's drafts, 2 for its plans, 1 for its records, 0 for everything else. */
function ownRank(where: DocWhere): number {
  if (where.kind !== "session" || !where.own) return 0;
  return where.record ? 1 : where.plan ? 2 : 3;
}
