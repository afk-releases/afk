import type { InboxItemBase, TodoReadingRow, TodoReading } from "./domain/activity";
import type { SpendItemRow, SpendScreen } from "./domain/chrome-status";
import type { RoleScope } from "./domain/jobs";
import type { PersonState } from "./domain/person-state";
import type { RefKind } from "./domain/journeys";
import type { TodoReferences } from "./domain/references";
import type { ExplorationDetails, ProductTodoMaps, TodoPane, NeedLeaf, WaitChain } from "./domain/route-contracts";
import type { Exploration, ExplorationWake } from "./domain/sessions";
import type { ExplorationYield, ListedTodo, Occurrence, ProductEpic, TodoFiledBySession, TodoNeed, TodoNeeds, TodoPlacing, TodoWait } from "./domain/todos";
import { hiddenLine } from "./hidden-line";
import { epicPlaces } from "./place-steps";
import { EVERYTHING, seesAll, seesOwner, seesProduct, type Sight } from "./sight";
import type { Caller } from "./reach";
import { hiddenKey, isHiddenKey } from "./hidden-key";
import type { Sees } from "./loop-sight";
import { needsLine, needsLineRefs } from "./incident-wait";
import { HIDDEN_TODO } from "./wait-loops";

/**
 * What a page a person reads says of work they can't see (AFK-1131): a
 * todo, an exploration, an epic or a document on a product they hold no
 * role on is cut from what they're sent, and said only as a count in its
 * place ("1 item on a product you can't see"). No ref, title, product name
 * or client name of it reaches them.
 *
 * These are the cuts `readRoute`'s `sight` runs after the memo, beside
 * AFK-1039's per-person row cuts (ADR 0077), so the memo stays one answer
 * for everyone. A Mac's person, a machine, and anyone holding All clients
 * see everything, so every function here hands them back what it was given.
 *
 * A need keeps whether it's met: the reader's own todo still reads as
 * waiting on work they can't see, rather than as free to start.
 */

/**
 * An item as Place's menu names it, cut for this reader (AFK-3594): `rowFor`
 * decides, from the row's owner (`rowOwner`, given only where it is another
 * product, as `ownerElsewhere` gives it), and words it by kind. A hidden
 * item keeps `rowFor`'s opaque key, which the press hands back and the route
 * reads back to the row it stands for (`unhiddenKey`).
 */
export function placeMenuItemFor<I extends { key: string; ref: string | null; title: string }>(item: I, owner: RoleScope | undefined, sight: Sight): I {
  const cut = rowFor({ key: item.key, name: item.title, ...(owner ? { owner } : {}) }, sight);
  return cut.key === item.key ? item : { ...item, key: cut.key, ref: null, title: cut.name };
}

/** The key among `keys` that a `hiddenKey` stands for, or the key itself where it is no hidden one; null where it stands for none of them. */
export function unhiddenKey(key: string, keys: readonly string[]): string | null {
  if (!isHiddenKey(key)) return key;
  return keys.find((k) => hiddenKey(k) === key) ?? null;
}

/**
 * What a page's refs name, as the reader may see it (AFK-1835): a todo or an
 * epic by its product, a session by its scope, so a client-altitude
 * exploration is judged at its client. One they can't see is deleted, which
 * leaves it exactly as a ref that names nothing.
 */
export function refKindsFor(refs: Record<string, RefKind>, sight: Sight): Record<string, RefKind> {
  if (seesAll(sight)) return refs;
  const out: Record<string, RefKind> = {};
  for (const [ref, kind] of Object.entries(refs)) {
    if ("productId" in kind ? seesProduct(sight, kind.productId) : seesOwner(sight, kind.scope)) out[ref] = kind;
  }
  return out;
}

/** A need as the reader may see it: whole, or blank but for whether it's met. */
export function needFor<N extends TodoNeed>(need: N, sight: Sight): N {
  if (need.hidden) return need;
  if (seesProduct(sight, need.productId)) return withPersonFor(seenNeed(need, sight), sight);
  // A linked todo's issue names the other product's tracker, key and replies, so it goes too (AFK-2656), a request's team and position with it (AFK-14299), and an Ask's person's word (AFK-14300).
  const { issue: _issue, issueProductId: _on, issueProductName: _name, request: _request, person: _person, ...rest } = need;
  return { ...rest, ref: "", id: hiddenKey(need.id), title: "", productId: "", productName: "", hidden: true } as N;
}

/** A need on a product the reader sees: a request's issue is on its linked todo's product, read under that product's cut (AFK-14299). */
function seenNeed<N extends TodoNeed>(need: N, sight: Sight): N {
  if (!need.issueProductId || seesProduct(sight, need.issueProductId)) return need;
  const { issue: _issue, issueProductId: _on, issueProductName: _name, ...seen } = need;
  return seen as N;
}

export function needList<N extends TodoNeed>(needs: N[], sight: Sight): N[] {
  return needs.some((n) => !n.hidden && (!seesProduct(sight, n.productId) || (n.issueProductId && !seesProduct(sight, n.issueProductId)) || n.person)) ? needs.map((n) => needFor(n, sight)) : needs;
}

export function needsFor(needs: TodoNeeds, sight: Sight): TodoNeeds {
  const cut: TodoNeeds = { needs: needList(needs.needs, sight), neededBy: needList(needs.neededBy, sight) };
  // A fix's held targets (AFK-2246): a target on a product the reader can't see isn't named, and what waits on it is cut as a need is.
  const holds = needs.holds?.filter((h) => seesProduct(sight, h.productId)).map((h) => ({ ...h, waiting: needList(h.waiting, sight) }));
  if (holds?.length) cut.holds = holds;
  const same = !needs.holds || (holds?.length === needs.holds.length && holds.every((h, i) => h.waiting === needs.holds![i].waiting));
  return cut.needs === needs.needs && cut.neededBy === needs.neededBy && same ? needs : cut;
}

export function placingFor(placing: TodoPlacing, sight: Sight): TodoPlacing {
  return { ...placing, marks: needList(placing.marks, sight), blockedBy: needList(placing.blockedBy, sight) };
}

/**
 * Need refs a line prints bare (AFK-14634), an incident's `needs` wait and a
 * held card's `heldBy`, as the reader may see them: each said by its row
 * among `needs`, the rows the reader's surface already holds for that todo,
 * in read_todo's words where its row is on a product they can't see. A ref
 * no row names is said the same way, so it fails closed.
 */
export function needRefsFor(refs: readonly string[], needs: readonly { ref: string; productId: string }[], sees: (productId: string) => boolean): string[] {
  const productOf = new Map(needs.map((n) => [n.ref, n.productId]));
  return refs.map((ref) => {
    const productId = productOf.get(ref);
    return productId !== undefined && sees(productId) ? ref : HIDDEN_TODO;
  });
}

/**
 * An incident's stamped wait as the reader may see it (AFK-14634): only a
 * `needs` wait names other work, and its refs are cut as `needRefsFor` cuts
 * them. A `needs` line that isn't `needsLine`'s goes out naming nothing.
 */
export function incidentWaitFor<W extends { kind: string; line: string }>(wait: W, needs: readonly { ref: string; productId: string }[], sees: (productId: string) => boolean): W {
  if (wait.kind !== "needs") return wait;
  const refs = needsLineRefs(wait.line);
  return { ...wait, line: needsLine(refs ? needRefsFor(refs, needs, sees) : [HIDDEN_TODO]) };
}

/**
 * The needs a placing left waiting on a decision (AFK-12885), as the reader
 * may see them: one on a product they can't see keeps its word and is
 * named by nothing else (AFK-1131).
 */
export function waitingFor<W extends { ref: string; productId: string }>(waiting: W[], sight: Sight): (W & { hidden?: true })[] {
  return waiting.map((w) => (seesProduct(sight, w.productId) ? w : { ...w, ref: "", productId: "", hidden: true as const }));
}

/** What a Place row says in place of the epic or milestone it is named by, where the reader can't see it, as the Roadmap says it. */
export const HIDDEN_EPIC_ROW = "An epic on a product you can't see";
export const HIDDEN_MILESTONE_ROW = "A milestone on a product you can't see";

/**
 * A Place row as the reader may see it (AFK-2033): a row is named by its
 * epic's or its milestone's ref and title, so where the reader can't see
 * that (`owner`, which the placing carries), the row says only what kind of
 * row it is, under an opaque key, keeping where it stands. The one function
 * that names a row as a reader may see it: a todo's placing, the Todos
 * tab's and Pace's placed rows.
 */
export function rowFor<R extends { key: string; name: string; ref?: string; owner?: RoleScope }>(row: R, sight: Sight): R {
  if (!row.owner) return row;
  const { owner, ...rest } = row;
  if (seesOwner(sight, owner)) return rest as R;
  // Its ref names what the reader can't see, as its name did (AFK-13320).
  const { ref: _ref, ...unnamed } = rest;
  return { ...unnamed, key: hiddenKey(row.key), name: row.key.startsWith("milestone:") ? HIDDEN_MILESTONE_ROW : HIDDEN_EPIC_ROW } as R;
}

/** A placing with its row as the reader may see it. */
function placedFor<P extends { row: TodoPlacing["row"] }>(placing: P, sight: Sight): P {
  return placing.row?.owner ? { ...placing, row: rowFor(placing.row, sight) } : placing;
}

/** A session that filed, made or wrote something, as the reader may see it. */
export function sessionFor(session: TodoFiledBySession, sight: Sight): TodoFiledBySession {
  if (session.hidden || seesOwner(sight, session.scope)) return session;
  return { ref: null, todoRef: null, sessionId: "", title: "", href: null, scope: null, hidden: true };
}

/**
 * A todo's reading as the reader may see it (AFK-1098): its needs, its
 * placing, its filer and its epic. One cut for an Activity card and a
 * todo's pane, since each is a todo with a `TodoReading`.
 */
export function readingFor<R extends TodoReading>(reading: R, sight: Sight): R {
  if (seesAll(sight)) return reading;
  const epicGone = reading.epic !== null && !seesProduct(sight, reading.epic.productId);
  const filedBy = reading.filedBy && sessionFor(reading.filedBy, sight);
  const cut: R = {
    ...reading,
    needs: needsFor(reading.needs, sight),
    placing: placedFor(placingFor(reading.placing, sight), sight),
    filedBy,
    epic: epicGone ? null : reading.epic,
    ...(epicGone ? { epicHidden: true as const } : {}),
  };
  // A row that carries its todo beside the reading (a pane, a card) loses the ids the reading cut (AFK-3785), and an Ask's person's word names no request the reader can't see (AFK-14300).
  const row = withPersonFor(cut, sight) as R & { todo?: RowIds };
  return row.todo ? { ...row, todo: idsFor(row.todo, epicGone, !filedBy || filedBy.hidden === true) } : cut;
}

/** A row with where an Ask's person stands, as the reader may see it (`personFor`); any other as it is. */
function withPersonFor<R extends object>(row: R, sight: Sight): R {
  const was = (row as { person?: PersonState }).person;
  const person = was && personFor(was, sight);
  return person === was ? row : { ...row, person };
}

/**
 * Where a person stands on an Ask as a reader may see it (AFK-14300): the
 * request a block on a team waits on, and the one whose answer put it back
 * to On it, go unnamed for a reader who can't see the request's product, as
 * `needFor` cuts the same request among the Ask's needs. The block still
 * reads, so its box says it waits on a request to the team.
 */
export function personFor(state: PersonState, sight: Sight): PersonState {
  if (seesAll(sight)) return state;
  const block = blockFor(state.block, sight);
  const told = toldFor(state.told, sight);
  return block === state.block && told === state.told ? state : { ...state, block, told };
}

function blockFor(block: PersonState["block"], sight: Sight): PersonState["block"] {
  const team = block?.on === "team" ? block : null;
  if (!team?.request || seesProduct(sight, team.request.productId)) return block;
  return { ...team, request: { id: hiddenKey(team.request.id), ref: "", productId: "" } };
}

function toldFor(told: PersonState["told"], sight: Sight): PersonState["told"] {
  if (told?.why.by !== "answer" || seesProduct(sight, told.why.productId)) return told;
  return { ...told, why: { ...told.why, request: "", productId: "" } };
}

/** The ids a todo's row names its epic and its filer by. */
type RowIds = { epicId?: string | null; creatorSessionId?: string | null };

/**
 * A todo's row with the ids of what its reading cut set to null (AFK-3785):
 * its epic's where the epic is cut, and its filer's where the filer is cut
 * or names no session. A key that lasts as long as the process would still
 * tell the reader which of their rows share one hidden epic or filer, so
 * neither goes as a `hiddenKey`.
 */
function idsFor<T extends RowIds>(todo: T, epicGone: boolean, filerGone: boolean): T {
  const epicId = epicGone && todo.epicId ? null : todo.epicId;
  const creatorSessionId = filerGone && todo.creatorSessionId ? null : todo.creatorSessionId;
  return epicId === todo.epicId && creatorSessionId === todo.creatorSessionId ? todo : { ...todo, epicId, creatorSessionId };
}

/**
 * The sessions among `ids` the reader can't see (AFK-3785): each one on a
 * scope they hold no role on, or with no session behind it, as `sessionFor`
 * cuts a named one. For a list whose rows name their filer or their writer
 * by id alone, worked out in one read of the sessions' scopes.
 */
export async function hiddenSessions(ids: (string | null)[], sight: Sight): Promise<ReadonlySet<string>> {
  const named = [...new Set(ids.filter((id): id is string => !!id))];
  if (seesAll(sight) || named.length === 0) return new Set();
  const { scopesOfSessions } = await import("./scope-of");
  const scopes = await scopesOfSessions(named);
  return new Set(named.filter((id) => !seesOwner(sight, scopes.get(id))));
}

/**
 * A list's todo rows (the Todos tab's halves) with the ids their maps cut set
 * to null (AFK-3785): the epic's where `mapsFor` put the row in
 * `todoEpicHidden`, and the filer's where it is a session the reader can't see.
 */
export async function listedIdsFor<T extends { ref: string } & RowIds>(rows: T[], epicHidden: readonly string[] | undefined, sight: Sight): Promise<T[]> {
  if (seesAll(sight)) return rows;
  const gone = new Set(epicHidden ?? []);
  const hidden = await hiddenSessions(rows.map((r) => r.creatorSessionId ?? null), sight);
  return rows.map((r) => idsFor(r, gone.has(r.ref), !!r.creatorSessionId && hidden.has(r.creatorSessionId)));
}

/** A list's need leaves as the reader may see them (AFK-1769): one elsewhere keeps only whether it is met. */
function leavesFor(needs: NeedLeaf[], sight: Sight): NeedLeaf[] {
  return needs.map((n) => (n.hidden || seesProduct(sight, n.productId) ? n : { ref: "", state: n.state, outcome: n.outcome, productId: "", hidden: true as const }));
}

/** The maps a product's Todos carries beside its rows (open or closed). */
export function mapsFor<M extends ProductTodoMaps>(maps: M, sight: Sight): M {
  if (seesAll(sight)) return maps;
  const todoEpic: ProductTodoMaps["todoEpic"] = {};
  const todoEpicHidden: string[] = [];
  for (const [ref, epic] of Object.entries(maps.todoEpic)) {
    if (seesProduct(sight, epic.productId)) todoEpic[ref] = epic;
    else todoEpicHidden.push(ref);
  }
  const map = <T, U>(record: Record<string, T>, f: (t: T) => U) =>
    Object.fromEntries(Object.entries(record).map(([k, v]) => [k, f(v)]));
  return {
    ...maps,
    todoNeeds: map(maps.todoNeeds, (n) => ({ needs: leavesFor(n.needs, sight) })),
    todoPlacing: map(maps.todoPlacing, (p) => placedFor(p, sight)),
    ...(maps.todoFiledBy ? { todoFiledBy: map(maps.todoFiledBy, (f) => sessionFor(f, sight)) } : {}),
    todoEpic,
    ...(todoEpicHidden.length ? { todoEpicHidden } : {}),
  };
}

/** One todo's pane, its wait included. */
export async function paneFor(pane: TodoPane, sight: Sight): Promise<TodoPane> {
  if (seesAll(sight)) return pane;
  return (await todoRowsFor([pane], sight, readingFor))[0];
}

/** What names a todo: the mentions and work rows on products the reader can't see, as counts. */
export function referencesFor(refs: TodoReferences, sight: Sight): TodoReferences {
  if (seesAll(sight)) return refs;
  // A commit or a pull request is the todo's own product's, which the gate already checked.
  const seen = (r: TodoReferences["mentions"][number]) => r.scope === undefined || seesOwner(sight, r.scope);
  const mentions = refs.mentions.filter(seen);
  const work = refs.work.filter(seen);
  const hidden = { mentions: refs.mentions.length - mentions.length, work: refs.work.length - work.length };
  return { ...refs, mentions, work, ...(hidden.mentions || hidden.work ? { hidden } : {}) };
}

/** Yield rows (an epic's members, an exploration's todos): those on products the reader can't see as a count, and each kept row's needs and wait cut. */
async function yieldsFor(rows: ExplorationYield[], sight: Sight): Promise<{ rows: ExplorationYield[]; hidden: number }> {
  const seen = rows.filter((r) => r.product !== null && seesProduct(sight, r.product.id));
  return { rows: await todoRowsFor(seen, sight, yieldFor), hidden: rows.length - seen.length };
}

/** A yield row's own needs as the reader may see them; its stall names only those, so one it can't see goes with that need's ref (AFK-1773). */
function yieldFor(r: ExplorationYield, sight: Sight): ExplorationYield {
  const needs = needList(r.needs, sight);
  const named = new Set(needs.map((n) => n.ref));
  const stalledOn = r.placing.stalledOn?.filter((ref) => named.has(ref));
  const { stalledOn: _stalledOn, ...placing } = r.placing;
  return { ...r, needs, placing: stalledOn?.length ? { ...placing, stalledOn } : placing };
}

/** An epic's pane: the members on products the reader can't see, as a count, and each member's wait cut. */
export async function epicFor(epic: ProductEpic, sight: Sight): Promise<ProductEpic> {
  if (seesAll(sight)) return epic;
  const { rows, hidden } = await yieldsFor(epic.todos, sight);
  const refs = new Set(rows.map((r) => r.todo.ref));
  return {
    ...epic,
    members: { open: epic.members.open.filter((r) => refs.has(r)), closed: epic.members.closed.filter((r) => refs.has(r)) },
    createdBy: epic.createdBy && sessionFor(epic.createdBy, sight),
    // A drawer on a product the reader can't see is said, never named, and
    // nothing it drew is shown (AFK-1318).
    drawnBy: epic.drawnBy.map((d) => {
      const seen = sessionFor(d, sight);
      return seen.hidden ? { ...seen, plans: [], designs: [] } : d;
    }),
    todos: rows,
    place: placeFor(epic, sight),
    ...(hidden ? { hiddenTodos: hidden } : {}),
  };
}

/**
 * An epic's Place as the reader may see it (AFK-1773): a press per member
 * they can see, naming only the needs they can, and the rest of what comes
 * along said as work elsewhere, as a row's Place says it.
 */
function placeFor({ place, todos }: ProductEpic, sight: Sight): ProductEpic["place"] {
  const unseen = new Set([
    ...todos.filter((r) => r.product === null || !seesProduct(sight, r.product.id)).map((r) => r.todo.ref),
    ...[...place.extra, ...place.blockedBy].filter((n) => !n.hidden && !seesProduct(sight, n.productId)).map((n) => n.ref),
  ]);
  const steps = place.steps.filter((s) => !unseen.has(s.ref)).map((s) => ({ ...s, with: s.with.filter((ref) => !unseen.has(ref)) }));
  const count = place.count - todos.filter((r) => unseen.has(r.todo.ref) && epicPlaces(r)).length;
  return { count, steps, extra: needList(place.extra, sight), blockedBy: needList(place.blockedBy, sight) };
}

/** An exploration's details: what it created, filed, wrote and drew on products the reader can't see, as counts, and each todo's wait cut. */
export async function detailsFor(details: ExplorationDetails, sight: Sight): Promise<ExplorationDetails> {
  if (seesAll(sight)) return details;
  const hidden: NonNullable<ExplorationDetails["hidden"]> = {};
  const keep = <T>(key: keyof typeof hidden, list: T[], sees: (t: T) => boolean): T[] => {
    const kept = list.filter(sees);
    if (kept.length < list.length) hidden[key] = list.length - kept.length;
    return kept;
  };
  const todos = await yieldsFor(details.todos, sight);
  if (todos.hidden) hidden.todos = todos.hidden;
  const kept = new Set(todos.rows.map((r) => r.todo.ref));
  const cut: ExplorationDetails = {
    ...details,
    created: keep("created", details.created, (p) => seesProduct(sight, p.id)),
    epics: keep("epics", details.epics, (e) => seesProduct(sight, e.productId)),
    todos: todos.rows,
    // An epic it created is counted once, by `epics` above; one it only filed
    // into is counted here. A block's refs resolve against the cut `todos`, so
    // a todo cut from there drops out of its block too.
    groups: details.groups
      .filter((g) => {
        if (seesProduct(sight, g.epic.productId)) return true;
        if (!g.created) hidden.epics = (hidden.epics ?? 0) + 1;
        return false;
      })
      // A block's refs are rows of `todos`, so one cut from there goes from its block too (AFK-2033).
      .map((g) => ({ ...g, filed: g.filed.filter((ref) => kept.has(ref)) })),
    documents: keep("documents", details.documents, (d) => seesOwner(sight, d.scope)),
    designs: keep("designs", details.designs, (d) => seesOwner(sight, d.scope)),
  };
  return Object.keys(hidden).length ? { ...cut, hidden } : cut;
}

/**
 * An exploration's row as the reader may see it (AFK-2033), wherever it is
 * sent: Explorations' list, a session's own row and the managers' role
 * sessions. What it filed and the epics it created keep only the refs on
 * products the reader sees, and the products it created likewise; nothing
 * stands in for a cut one, since no screen draws them. A wake whose asker or
 * sender the reader can't see loses its ref and its name, so its line says
 * "a Do". It decides from what the row carries (`elsewhere`, a wake's `on`),
 * which it drops, never from a read.
 */
export function explorationFor<X extends Pick<Exploration, "where" | "filed" | "epics" | "created" | "wake" | "wokenBy" | "elsewhere">>(row: X, sight: Sight): X {
  if (seesAll(sight)) return row;
  const home = row.where.altitude === "product" ? row.where.id : null;
  const seesRef = (ref: string) => {
    const on = row.elsewhere?.[ref] ?? home;
    return on !== null && seesProduct(sight, on);
  };
  const { elsewhere: _elsewhere, ...rest } = row;
  return {
    ...rest,
    filed: row.filed.filter(seesRef),
    epics: row.epics.filter(seesRef),
    created: row.created.filter((p) => seesProduct(sight, p.id)),
    wake: wakeFor(row.wake, sight),
    wokenBy: wakeFor(row.wokenBy, sight),
  } as X;
}

function wakeFor(wake: ExplorationWake | null, sight: Sight): ExplorationWake | null {
  if (!wake) return wake;
  const { on, ...rest } = wake;
  if ((!wake.ref && !wake.from) || seesOwner(sight, on ?? null)) return rest;
  const { from: _from, ...bare } = rest;
  return { ...bare, ref: null };
}

/**
 * Inbox items: what each unblocks, and an ask's row, its wait included. What
 * waits behind it is a count, which a cut keeps. A lean item (AFK-2116)
 * carries no ask's row: its pane reads it from `GET /api/todos/[id]`, which
 * `paneFor` cuts.
 */
export async function inboxItemsFor<T extends InboxItemBase & { ask?: TodoReadingRow | { raisedAt: string | null; clickOp?: true; person?: PersonState } }>(items: T[], sight: Sight): Promise<T[]> {
  if (seesAll(sight)) return items;
  const rowOf = (i: T) => (i.ask && "todo" in i.ask ? i.ask : null);
  const asks = items.flatMap((i) => rowOf(i) ?? []);
  const cut = new Map((await todoRowsFor(asks, sight, readingFor)).map((row, n) => [asks[n], row]));
  return items.map((item) => {
    const row = rowOf(item);
    // A lean item's ask carries its person's word beside its time, cut as a row's is (AFK-14300).
    const ask = row ? cut.get(row)! : item.ask && withPersonFor(item.ask, sight);
    return { ...item, unblocks: needList(item.unblocks, sight), ...(ask ? { ask } : {}) };
  });
}

/** What a cut wait says in place of the work it names: `waitLabel` and `queuedLead` read it as they read a ref or a name. */
const HIDDEN_WORK = "work on a product you can't see";
const HIDDEN_SESSION = "a session on a product you can't see";
/** What a written wait says outside its product (AFK-2247); a cut check says `a credential check` (`wait-kinds.ts`). */
export const HIDDEN_CONDITION = "a written condition";
/** An occurrence as a reader outside its product sees it (AFK-11122): its kind, with nothing it names of the product. */
function hiddenOccurrence(o: Occurrence): Occurrence {
  switch (o.on) {
    case "serves":
      return { on: "serves", target: "", repo: "", commit: "" };
    case "alert":
      return { on: "alert", source: "" };
    case "judgement":
      return { on: "judgement", target: "", state: o.state };
    case "route":
      return { on: "route", route: "" };
    case "export":
      return o;
  }
}
/** What a health wait says in place of a tier's URL outside its product (AFK-2033). */
const HIDDEN_TIER = "a tier on a product you can't see";

/**
 * A todo's own wait as the reader may see it, and the why beside it: the
 * cutter for a list of todos, worked out in one read of the todos and the
 * sessions those waits name. Every kind of `TodoWait` is a case of one
 * exhaustive switch (AFK-2033), so a kind added to the union fails the
 * typecheck here until it says what it hides; nothing passes uncut by being
 * left out.
 *
 * Two families of what a wait names:
 * - **Work elsewhere**: a todo, a session or a delivery's carrier on any
 *   product (a Do on one product waiting on another's work), cut by the
 *   product or scope that work is on.
 * - **Its own product's**: a vault, a secret, a line of prose, a check's
 *   output or a verdict, cut where the reader can't see the todo's own product.
 */
export async function waitsFor<T extends Pick<ListedTodo, "waitOn" | "productId">>(
  todos: T[],
  sight: Sight,
): Promise<(todo: T) => T> {
  const keep = (todo: T) => todo;
  if (seesAll(sight)) return keep;
  const waits = todos.flatMap((t) => (t.waitOn ? [t.waitOn] : []));
  if (waits.length === 0) return keep;
  const todoIds = waits.flatMap((w) => (w.kind === "todo" ? [w.todoId] : []));
  // A delivery wait's `by` names the todo that delivers it, on any product (AFK-1724).
  const byRefs = waits.flatMap((w) => (w.kind === "delivery" && w.by ? [w.by] : []));
  const sessionIds = waits.flatMap((w) => (w.kind === "origin" ? [w.sessionId] : []));
  const named = waits.some((w) => w.kind === "session");
  const { listProductNames, todosByIds, todosByRefs } = await import("./store/bound/products");
  const { scopesOfSessions } = await import("./scope-of");
  const [waited, carriers, slugs, originScope] = await Promise.all([
    todoIds.length > 0 ? todosByIds(todoIds) : Promise.resolve(new Map<string, { productId: string }>()),
    byRefs.length > 0 ? todosByRefs(byRefs) : Promise.resolve(new Map<string, { productId: string }>()),
    named ? listProductNames() : Promise.resolve([]),
    scopesOfSessions(sessionIds),
  ]);
  const productOfSlug = new Map(slugs.map((p) => [p.slug, p.id]));
  // A session's name leads with its product's slug: `afk/do/AFK-1131`.
  const seesName = (name: string) => {
    const id = productOfSlug.get(name.split("/")[0]);
    return id ? seesProduct(sight, id) : seesAll(sight);
  };
  const cut = (wait: TodoWait, productId: string): TodoWait => {
    const own = seesProduct(sight, productId);
    switch (wait.kind) {
      case "todo": {
        const on = waited.get(wait.todoId)?.productId;
        return on && seesProduct(sight, on) ? wait : { kind: "todo", todoId: hiddenKey(wait.todoId), ref: HIDDEN_WORK };
      }
      case "session":
        return seesName(wait.name) ? wait : { kind: "session", name: HIDDEN_SESSION };
      case "origin":
        return seesOwner(sight, originScope.get(wait.sessionId)) ? wait : { kind: "origin", sessionId: "", name: HIDDEN_SESSION };
      case "delivery": {
        // A carrier the reader can't see goes unnamed: the wait still says what it waits on.
        if (!wait.by) return wait;
        const on = carriers.get(wait.by)?.productId;
        if (on && seesProduct(sight, on)) return wait;
        const { by: _by, ...rest } = wait;
        return rest;
      }
      // A check or a written condition names what its own todo's product or
      // client holds (AFK-2247): a vault, a secret, a credential, a line of
      // prose. Outside that product it says only what kind of wait it is.
      case "check":
        return own ? wait : { kind: "check", check: { kind: "credential", scope: "product", name: "" } };
      case "written":
        return own ? wait : { kind: "written", condition: HIDDEN_CONDITION };
      // An occurrence names its product's targets, alert sources and a judgement's words (AFK-11122): outside it, only which kind of occurrence, and since when.
      case "occurrence":
        return own ? wait : { kind: "occurrence", occurrence: hiddenOccurrence(wait.occurrence), after: wait.after };
      // A landing or a Verify names only its own todo's repo and branch, so
      // those pass (AFK-2290). What its Do hears of how it ended quotes a
      // failed check's output, the commits a conflict met or a Verify's
      // findings, which are its product's, so that goes.
      // Where an accepted wait's journeys and still stood quotes a redirect's words, which are its product's.
      case "accepted": {
        if (own || wait.lines === undefined) return wait;
        const { lines: _lines, ...rest } = wait;
        return rest;
      }
      // A turn for room names afk's own cell and the Do's session, which only its own product sees.
      case "room":
        return own ? wait : { kind: "room", cellId: "", holder: "", since: wait.since, need: wait.need };
      // A sandbox copy's group names afk's sandbox and the todo, which only its own product sees (AFK-10914).
      case "copy":
        return own ? wait : { kind: "copy", group: "", name: wait.name, state: wait.state, place: wait.place, outcome: wait.outcome };
      case "landing":
      case "verify": {
        if (own || wait.said === undefined) return wait;
        const { said: _said, ...rest } = wait;
        return rest;
      }
      // A held change's amendment is its product's trust todo (AFK-2863): outside it, only that it waits on a verdict.
      case "guardrail":
        return own ? wait : { kind: "guardrail", holdId: "" };
      // A tier's URL names its product's host, and the sweep's line on why it can't be met quotes it: outside it, only that a tier is waited on, at its commit.
      case "health":
        return own ? wait : { kind: "health", url: HIDDEN_TIER, commit: wait.commit };
      // What these name is afk's own or nothing: a role's name, an answer
      // from the user, afk's published commit, Colima's restart, the todo's
      // own needs, and a retired review's range and gate line.
      case "sitting":
      case "card":
      case "role":
      case "install":
      case "colima_restart":
      case "needs":
      case "verdicts":
        return wait;
      default: {
        // A kind a later release wrote (`UNKNOWN_WAIT_KIND`): this one can't
        // say what it names, so outside its product it keeps only its kind.
        const unknown: never = wait;
        return own ? unknown : ({ kind: (unknown as { kind: string }).kind } as unknown as TodoWait);
      }
    }
  };
  // A cut wait's why goes with it: a Do's why names what it waits on
  // ("waiting for FIX-12 to land"), and an origin's says whose answer (AFK-1455).
  return (todo) => {
    if (!todo.waitOn) return todo;
    const waitOn = cut(todo.waitOn, todo.productId);
    if (waitOn === todo.waitOn) return todo;
    return "restWhy" in todo ? { ...todo, waitOn, restWhy: null } : { ...todo, waitOn };
  };
}

/**
 * Rows that each carry a todo, as the reader may see them (AFK-2033): the
 * row's reading, by the cutter its shape takes (`readingFor` or a
 * list's own), and its todo's wait and why, in one
 * call, so no read cuts one half of a row and sends the other whole, as
 * AFK-1269's three reads did. A list of bare todos, with no reading, is
 * `waitsFor`'s.
 */
export async function todoRowsFor<R extends { todo: Pick<ListedTodo, "waitOn" | "productId"> }>(
  rows: R[],
  sight: Sight,
  reading: (row: R, sight: Sight) => R,
): Promise<R[]> {
  if (seesAll(sight)) return rows;
  const read = rows.map((r) => reading(r, sight));
  const waitSeen = await waitsFor(read.map((r) => r.todo), sight);
  return read.map((r) => ({ ...r, todo: waitSeen(r.todo) }));
}

/**
 * A card's chain as the reader may see it (AFK-1923): an end on a product
 * they can't see names no ref, as a hidden wait names none, and a fix there
 * is left out. Where it ends still places the card, which says no more than
 * its column already does.
 */
export function chainFor(chain: WaitChain | null, sight: Sight): WaitChain | null {
  if (!chain || seesAll(sight)) return chain;
  const hidden = chain.behind && !seesProduct(sight, chain.behind.productId);
  const person = chain.behind?.person;
  return {
    behind: hidden ? { act: chain.behind!.act, ref: "", productId: "", direct: false, hidden: true } : person ? { ...chain.behind!, person: personFor(person, sight) } : chain.behind,
    fixes: chain.fixes.filter((f) => seesProduct(sight, f.productId)),
    ...(chain.upstream && seesProduct(sight, chain.upstream.productId) ? { upstream: chain.upstream } : {}),
  };
}

/** The words a cut wait replaced, so a line built from them (a queued card's lead) can be said again. */
export function waitWords(before: TodoWait | null, after: TodoWait | null): [string, string] | null {
  if (!before || !after || before === after) return null;
  if (before.kind === "todo" && after.kind === "todo") return [before.ref, after.ref];
  if ((before.kind === "session" || before.kind === "origin") && before.kind === after.kind) return [before.name, after.name];
  return null;
}

export type { Sees } from "./loop-sight";

/** A person's `Sees`, by their sight. */
export function personSees(sight: Sight): Sees {
  return (productId) => seesProduct(sight, productId);
}

/**
 * A session's `Sees`, by its reach (`reach.ts`): its own product, its
 * client's others unless kept apart, and its whole-product grants. afk's own
 * sessions read every product under the shared hub's terms, and a call with
 * no session behind it is the user's own, so both see everything.
 */
export function callerSees(caller: Caller): Sees {
  if (caller.kind === "anyone" || caller.platform) return () => true;
  return (productId) => caller.read.has(productId);
}

/**
 * A session's reach as the `Sight` a page's cuts read (AFK-2517), so a tool
 * cuts what it says as the page would for a viewer of each product the
 * session reads; afk's own sessions and a call with no session behind it see
 * everything, as `callerSees` has them.
 */
export function callerSight(caller: Caller): Sight {
  if (caller.kind === "anyone" || caller.platform) return EVERYTHING;
  return { all: null, clients: {}, products: Object.fromEntries([...caller.read].map((id) => [id, "viewer" as const])) };
}

/**
 * Spend's lists (a product's todos, explorations and epics, and an eval's
 * todo): a row on a product the reader can't see, such as a member's epic
 * homed elsewhere, folds into one row saying so, which keeps its dollars so
 * the lists still add up to the window.
 */
export async function spendFor(screen: SpendScreen, sight: Sight): Promise<SpendScreen> {
  if (seesAll(sight)) return screen;
  const { listClients } = await import("./store/bound/clients");
const { listProductNames } = await import("./store/bound/products");
  const [products, clients] = await Promise.all([listProductNames(), listClients()]);
  // Rows name their product, not its id: a name two products share is seen only where both are.
  const sees = (row: { product: string | null; client?: string | null }) => {
    if (row.product) {
      const ids = products.filter((p) => p.name === row.product).map((p) => p.id);
      return ids.length > 0 && ids.every((id) => seesProduct(sight, id));
    }
    if (row.client) {
      const ids = clients.filter((c) => c.name === row.client).map((c) => c.id);
      return ids.length > 0 && ids.every((id) => seesOwner(sight, { kind: "client", id }));
    }
    return true;
  };
  const fold = (rows: SpendItemRow[], noun: [string, string]): SpendItemRow[] => {
    const hidden = rows.filter((r) => !sees(r));
    if (hidden.length === 0) return rows;
    return [
      ...rows.filter(sees),
      {
        ref: null,
        title: hiddenLine(hidden.length, noun),
        href: null,
        product: null,
        client: null,
        sessions: hidden.reduce((n, r) => n + r.sessions, 0),
        usd: hidden.reduce((n, r) => n + r.usd, 0),
      },
    ];
  };
  return {
    ...screen,
    todos: fold(screen.todos, ["todo", "todos"]),
    explorations: fold(screen.explorations, ["exploration", "explorations"]),
    epics: fold(screen.epics, ["epic", "epics"]),
    other: screen.other.map((r) => (r.startedFrom && !sees(r) ? { ...r, startedFrom: null, product: null } : r)),
  };
}
