import type { PgDb } from "./connection";
import { BY_PLATFORM, bySessionOr, type AskCheck, type AskStep, type AskWorking, type LinkedIssue, type ListedTodo, type NeedAdder, type Todo, type TodoActor, type TodoFiledBy, type TodoHold, type TodoWait } from "../domain/todos";
import type { StoredClickOp } from "../domain/click-ops";
import type { TodoRequest } from "../domain/requests";
import type { AskSuperseded } from "./ask-teams";
import { BY_SET, byParam } from "./todo-history";
import { fixesHolding, loopsBack, openEdges, openEdgesFrom } from "./loops";
import { loopRefusal, sessionWaitRef, standingLoops, type StandingLoop } from "../wait-loops";
import type { LoopEdge } from "../domain/wait-loops";
import { loopFor, type Sees } from "../loop-sight";

const ALL: Sees = () => true;

/**
 * The adder's columns on a new edge (AFK-2904), in the order every insert
 * names them after the two ends: `added_by_session_id`,
 * `added_by_person_id`, `added_by_person_name`.
 */
export function adderOf(by: NeedAdder | undefined): [string | null, string | null, string | null] {
  return [by?.sessionId ?? null, by?.person?.id ?? null, by?.person?.name ?? null];
}

/** Who adds an edge (AFK-2904), as the one who writes it (AFK-3142) says: afk itself, or nobody known, adds none. */
export function adderOfActor(by: TodoActor | null): NeedAdder | undefined {
  return by?.kind === "session" ? { sessionId: by.sessionId } : by?.kind === "person" ? { person: by.person } : undefined;
}

/**
 * A loop refusal in the words its reader may see (AFK-2320): the edge being
 * written and the path back, each todo on a product they can't see said
 * without its ref. `sees` is the writer's sight or reach; left out, the
 * caller sees everything.
 */
export function seenRefusal(edge: Omit<LoopEdge, "fromId" | "toId" | "at" | "open">, back: readonly LoopEdge[], sees: Sees = ALL): string {
  const [written] = loopFor([{ ...edge, fromId: "", toId: "", at: "", open: true }], sees);
  return loopRefusal(written, loopFor(back, sees));
}

/** The need edge `todo` → `need`, as a refusal says it. */
const needEdge = (todo: { ref: string; productId: string }, need: { ref: string; productId: string }) => ({
  fromRef: todo.ref,
  fromProductId: todo.productId,
  toRef: need.ref,
  toProductId: need.productId,
  kind: "need" as const,
  label: null,
});

/** One edge a milestone's walk crosses (AFK-2905): `parent` needs `id`, added at `addedAt` by `adder`, null before AFK-2904. */
export interface ClosureEdge {
  parent: string;
  id: string;
  addedAt: string;
  adder: NeedAdder | null;
}

/** One edge into a todo the walk down from `start` reached: `parent` is what it needs. */
export interface DownRow {
  start: string;
  parent: string;
  id: string;
}

/**
 * The walk down from each start, nearest first: a breadth-first pass over the
 * edges into the todos the statement reached, oldest edge first within a
 * level. The statement's rows are `(start, id)` with no depth, so its `UNION`
 * dedupes them and would stop a loop too; the order is put back here.
 */
export function nearestFirst(rows: DownRow[]): Map<string, string[]> {
  const children = new Map<string, Map<string, string[]>>();
  for (const row of rows) {
    const byParent = children.get(row.start) ?? new Map<string, string[]>();
    children.set(row.start, byParent);
    byParent.set(row.parent, [...(byParent.get(row.parent) ?? []), row.id]);
  }
  const out = new Map<string, string[]>();
  for (const [start, byParent] of children) {
    const seen = new Set([start]);
    const order: string[] = [];
    for (let i = -1, at = start; i < order.length; at = order[++i]) {
      for (const id of byParent.get(at) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        order.push(id);
      }
    }
    out.set(start, order);
  }
  return out;
}

/**
 * What the needs take of the todos' area (`makeProducts` in `products.ts`),
 * declared here rather than read off it, since `products.ts` loads this
 * module (AFK-5216); handing the area in is where tsc checks they match.
 */
interface Products {
  getTodo(idOrRef: string): Promise<Todo | null>;
  listedTodosByIds(ids: string[]): Promise<Map<string, ListedTodo>>;
  todosByKeys(keys: string[]): Promise<Map<string, Todo>>;
  createTodo(productId: string, title: string, filedBy: TodoFiledBy, body?: string, surfacesOn?: string | null): Promise<Todo>;
  setTodoHold(
    id: string,
    hold: TodoHold,
    action: string | null,
    check: AskCheck | null,
    working?: AskWorking | null,
    steps?: AskStep[] | null,
    due?: string | null,
    clickOp?: StoredClickOp | null,
  ): Promise<Todo | null>;
  setTodoIssue(by: TodoActor | null, id: string, issue: LinkedIssue, body?: string): Promise<Todo | null>;
  appendTodoBody(by: TodoActor | null, id: string, text: string): Promise<Todo | null>;
  setTodoState(by: TodoActor | null, id: string, state: "open" | "closed", outcome?: "done" | "wont_do", closedBy?: string | null, person?: null, stop?: boolean): Promise<Todo | null>;
}

/** Both ends of the edges touching one todo, each as the todo it names. */
export interface NeedsOf {
  /** What this todo needs done before it can be started, oldest edge first. */
  needs: ListedTodo[];
  /** The todos that need this one, oldest edge first. */
  neededBy: ListedTodo[];
}

/**
 * A todo a hold may be filed for: open work, or the one open Ask a filing
 * session writes a request for (AFK-14300). Throws on anything else.
 */
function holdableWork(todo: Todo | undefined, ref: string, forAsk: string | undefined): Todo {
  if (!todo) throw new Error(`no todo ${ref}`);
  if (todo.state !== "open") throw new Error(`${todo.ref} is closed — a hold holds open work`);
  const theAsk = todo.hold === "ask" && todo.id === forAsk;
  if (todo.hold !== null && !theAsk) throw new Error(`${todo.ref} is itself a hold, not work`);
  return todo;
}

/**
 * Needs edges between todos (AFK-170, ADR 0019): `todo_id` cannot be started
 * until `needs_todo_id` is done.
 *
 * One kind of edge, and nothing stored about it but who added it and when
 * (`added_by_*`, `added_at`, AFK-2904), written once when the edge is made
 * and never again: a park re-dates `created_at` and leaves them. Whether a need is met is read
 * off the todo it names at every read (`needs.ts`), so a close writes nothing
 * here. Nothing removes an edge but a cut — somebody's act — or the cascade
 * from a todo at either end ceasing to exist; the platform never decides an
 * edge has stopped holding.
 *
 * Edges cross products freely: refs are global, and a todo parked behind a
 * sibling product's is the case that started it.
 */
export function makeNeeds(db: PgDb, products: Products) {
  async function requireTodo(idOrRef: string): Promise<Todo> {
    const todo = await products.getTodo(idOrRef);
    if (!todo) throw new Error(`no todo ${idOrRef} — a need names a todo by its ref`);
    return todo;
  }

  /**
   * Why `todo`'s Do may not park on `wait`, nor `todo` await a delivery on
   * the Backlog (AFK-2611), or null where it may (AFK-2305):
   * where what the wait reaches — a session's todo, or the open fixes
   * holding a delivery target — already reaches `todo`, through needs,
   * parked Dos' waits and Backlog delivery awaits, so each would wait on the
   * other for ever. A wait on a todo is a need (`parkTodoNeed`), refused as
   * needs are; the other kinds name no todo. `awaits` says the wait is a
   * Backlog await, so the refusal names no Do. One statement for the walk.
   */
  async function waitLoopProblem(todoIdOrRef: string, wait: TodoWait, sees: Sees = ALL, awaits = false): Promise<string | null> {
    const todo = await products.getTodo(todoIdOrRef);
    if (!todo) return null;
    let starts: string[] = [];
    let label: string | null = null;
    if (wait.kind === "session") {
      const ref = sessionWaitRef(wait.name);
      const reached = ref ? await products.getTodo(ref) : null;
      if (reached && reached.id !== todo.id) starts = [reached.id];
      label = wait.name;
    } else if (wait.kind === "delivery") {
      starts = (await fixesHolding(db, todo.productId, wait.target)).filter((id) => id !== todo.id);
      label = wait.target;
    } else if (wait.kind === "todo") {
      starts = wait.todoId === todo.id ? [] : [wait.todoId];
    }
    if (starts.length === 0) return null;
    const loops = await loopsBack(db, starts, todo.id);
    for (const start of starts) {
      const back = loops.get(start);
      if (back) {
        const edge = { fromRef: todo.ref, fromProductId: todo.productId, toRef: back[0].fromRef, toProductId: back[0].fromProductId };
        return seenRefusal({ ...edge, kind: wait.kind as LoopEdge["kind"], label, ...(awaits ? { awaits: true as const } : {}) }, back, sees);
      }
    }
    return null;
  }

  /** The loops standing among open todos on the whole board (AFK-2305), each once, from its newest edge: two statements. */
  async function standingWaitLoops(): Promise<StandingLoop[]> {
    return standingLoops(await openEdges(db));
  }

  /** The open edges a parked card's chain runs along from each of these todos (AFK-1923), through open todos only: one statement. */
  async function waitChainEdges(todoIds: string[]): Promise<LoopEdge[]> {
    return await openEdgesFrom(db, todoIds);
  }

  /**
   * The todo and the needs it is to have, each resolved in one statement,
   * checked in the order given, and the ids to write (AFK-727). One walk
   * covers every candidate, through needs and parked Dos' waits.
   *
   * A loop is refused because it is two todos neither of which could ever be
   * started, and so is one running through a parked Do's wait (AFK-2305,
   * `loops.ts`), whose Do could never be revived. Replacing a todo's needs
   * cannot open or close a loop through that same todo's own edges, since a
   * path back to it ends on reaching it; so each candidate is checked against
   * the graph as it stands.
   *
   * A new end on a product the caller can't see is refused in the words an
   * unknown ref gets (AFK-3831), so a guessed ref names nothing. An edge
   * already standing there is kept and returned as `hidden`: a session can't
   * name it to keep it, so replacing a todo's needs leaves it alone.
   */
  async function resolveNeeds(
    todoIdOrRef: string,
    needs: string[],
    missingTodo: string,
    sees: Sees = ALL,
  ): Promise<{ todo: { id: string; ref: string }; wanted: string[]; hidden: string[] }> {
    const rows = (await db
      .prepare(
        `SELECT k.key AS "key", t.id, t.ref, t.product_id AS "productId" FROM json_array_elements_text(?::json) AS k(key)
           JOIN todos t ON t.id = k.key OR t.ref = upper(trim(k.key))`,
      )
      .all(JSON.stringify([todoIdOrRef, ...needs]))) as { key: string; id: string; ref: string; productId: string }[];
    const found = new Map(rows.map((r) => [r.key, r]));
    const todo = found.get(todoIdOrRef);
    if (!todo) throw new Error(missingTodo);
    const candidates = needs.flatMap((ref) => {
      const need = found.get(ref);
      return need && need.id !== todo.id ? [need.id] : [];
    });
    const standing =
      sees === ALL
        ? []
        : ((await db
            .prepare(`SELECT t.id, t.product_id AS "productId" FROM todo_needs n JOIN todos t ON t.id = n.needs_todo_id WHERE n.todo_id = ?`)
            .all(todo.id)) as { id: string; productId: string }[]);
    const stands = new Set(standing.map((r) => r.id));
    const loops = await loopsBack(db, candidates, todo.id);
    const wanted: string[] = [];
    for (const ref of needs) {
      const need = found.get(ref);
      if (!need || (!sees(need.productId) && !stands.has(need.id))) throw new Error(`no todo ${ref} — a need names a todo by its ref`);
      if (need.id === todo.id) throw new Error(`${todo.ref} cannot need itself`);
      const back = loops.get(need.id);
      if (back) throw new Error(seenRefusal(needEdge(todo, need), back, sees));
      if (!wanted.includes(need.id)) wanted.push(need.id);
    }
    return { todo, wanted, hidden: standing.filter((r) => !sees(r.productId)).map((r) => r.id) };
  }

  /** Edges from `todoId` onto each of `needIds`, in the order given, added by `by`, in one statement. Existing ones are left alone, adder and all. */
  async function insertEdges(by: TodoActor | null, todoId: string, needIds: string[]): Promise<void> {
    if (needIds.length === 0) return;
    await db
      .prepare(
        `INSERT INTO todo_needs (todo_id, needs_todo_id, added_by_session_id, added_by_person_id, added_by_person_name)
         SELECT ?, value, ?, ?, ? FROM json_array_elements_text(?::json) WITH ORDINALITY AS w(value, i) WHERE ${BY_SET} ORDER BY i
         ON CONFLICT DO NOTHING`,
      )
      .run(todoId, ...adderOf(adderOfActor(by)), JSON.stringify(needIds), byParam(by));
  }

  /** `todo` needs `need` from now on, added by `by`. Idempotent; refused with the problem's own words. */
  async function addTodoNeed(by: TodoActor | null, todoIdOrRef: string, needIdOrRef: string, sees: Sees = ALL): Promise<void> {
    // One transaction: the loop check decides the write, and another edge
    // written between them could close a loop.
    await db.transaction(async () => {
      const { todo, wanted } = await resolveNeeds(todoIdOrRef, [needIdOrRef], `no todo ${todoIdOrRef}`, sees);
      await insertEdges(by, todo.id, wanted);
    })();
  }

  /** `todo` needs each of `needs` from now on, added by `by`, in one write: refused whole where any one would be (AFK-3594). */
  async function addTodoNeeds(by: TodoActor | null, todoIdOrRef: string, needs: string[], sees: Sees = ALL): Promise<void> {
    await db.transaction(async () => {
      const { todo, wanted } = await resolveNeeds(todoIdOrRef, needs, `no todo ${todoIdOrRef}`, sees);
      await insertEdges(by, todo.id, wanted);
    })();
  }

  /**
   * `todoId` needs each of `needIds` that wouldn't close a loop, added by
   * `by`, and returns those it added (AFK-12521): a todo joining an epic a
   * milestone holds becomes the milestone's need, and a join is never
   * refused for a need that would close a loop, which is left out. An edge
   * already standing keeps who added it, and isn't returned.
   */
  async function addNeedsWhereNoLoop(by: TodoActor | null, todoId: string, needIds: string[]): Promise<string[]> {
    const wanted = [...new Set(needIds)].filter((id) => id !== todoId);
    if (wanted.length === 0) return [];
    return await db.transaction(async () => {
      const loops = await loopsBack(db, wanted, todoId);
      const free = wanted.filter((id) => !loops.has(id));
      if (free.length === 0) return [];
      const standing = new Set(
        ((await db
          .prepare(`SELECT needs_todo_id AS id FROM todo_needs WHERE todo_id = ? AND needs_todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`)
          .all(todoId, JSON.stringify(free))) as { id: string }[]).map((r) => r.id),
      );
      await insertEdges(by, todoId, free);
      return free.filter((id) => !standing.has(id));
    })();
  }

  /**
   * `todo` needs `need`, written as of now (AFK-1921): the edge a Do parks
   * on. One already standing is written again, its `created_at` moved to
   * now, so a need a person's Start went past
   * holds the Do's revive again once the Do parks on it. Only `created_at`
   * moves: who added it and when stay as they were (AFK-2904), and a new
   * edge is added by `by`. Refused as `addTodoNeed` refuses.
   */
  async function parkTodoNeed(by: TodoActor | null, todoIdOrRef: string, needIdOrRef: string, sees: Sees = ALL): Promise<void> {
    await db.transaction(async () => {
      const { todo, wanted } = await resolveNeeds(todoIdOrRef, [needIdOrRef], `no todo ${todoIdOrRef}`, sees);
      if (wanted.length === 0) return;
      await db
        .prepare(
          `INSERT INTO todo_needs (todo_id, needs_todo_id, added_by_session_id, added_by_person_id, added_by_person_name)
           SELECT ?, ?, ?, ?, ? WHERE ${BY_SET}
           ON CONFLICT (todo_id, needs_todo_id) DO UPDATE SET created_at = statement_timestamp()`,
        )
        .run(todo.id, wanted[0], ...adderOf(adderOfActor(by)), byParam(by));
    })();
  }

  /**
   * The needs written onto each of these todos since its card last went on
   * Activity (AFK-1921), in the order they were written, keyed by todo id —
   * what holds a parked Do's revive while open, and revives it closed as
   * won't do. Those written before are ones a person's Start went past. A
   * todo off Activity, or with none, is absent. One statement.
   */
  async function needsSinceStart(todoIds: string[]): Promise<Map<string, ListedTodo[]>> {
    const out = new Map<string, ListedTodo[]>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT n.todo_id, n.needs_todo_id FROM todo_needs n
           JOIN todos t ON t.id = n.todo_id AND t.on_activity_at IS NOT NULL AND n.created_at >= t.on_activity_at
          WHERE n.todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY n.created_at, n.rowid`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as { todo_id: string; needs_todo_id: string }[];
    const todos = await endsOf(rows, []);
    for (const row of rows) {
      const to = todos.get(row.needs_todo_id);
      if (!to) continue;
      out.set(row.todo_id, [...(out.get(row.todo_id) ?? []), to]);
    }
    return out;
  }

  /** Cut one edge. False when there was none to cut. */
  async function removeTodoNeed(by: TodoActor | null, todoIdOrRef: string, needIdOrRef: string): Promise<boolean> {
    const todo = await requireTodo(todoIdOrRef);
    const need = await products.getTodo(needIdOrRef);
    if (!need) return false;
    const { changes } = await db
      .prepare(`DELETE FROM todo_needs WHERE todo_id = ? AND needs_todo_id = ? AND ${BY_SET}`)
      .run(todo.id, need.id, byParam(by));
    return changes > 0;
  }

  /**
   * Everything `todo` needs, replaced by `needs` — the whole-set write
   * `update_todo` makes, with `[]` cutting every edge.
   *
   * Every refusal is found before anything is written, so one bad ref in a set
   * of three leaves the old set standing. An edge in both sets is left alone
   * rather than rewritten, so it keeps its place in the order edges were
   * written, which is the order a mark reads them in, and keeps who added it
   * and when (AFK-2904): only a new edge is added by `by`.
   */
  async function setTodoNeeds(by: TodoActor | null, todoIdOrRef: string, needs: string[], sees: Sees = ALL): Promise<void> {
    // The checks sit inside the transaction too: an edge written between
    // them and the write could close a loop they did not see. One statement
    // resolves the set, one checks it, and one writes it (AFK-727).
    await db.transaction(async () => {
      const { todo, wanted, hidden } = await resolveNeeds(
        todoIdOrRef,
        needs,
        `no todo ${todoIdOrRef} — a need names a todo by its ref`,
        sees,
      );
      // A standing need the caller can't see stays: it can't name it to keep it.
      const kept = [...wanted, ...hidden.filter((id) => !wanted.includes(id))];
      const [session, personId, personName] = adderOf(adderOfActor(by));
      // The setting in both halves: whichever the planner runs first sets it.
      const set = BY_SET.replace("?::text", "@by::text");
      await db
        .prepare(
          `WITH gone AS (
             DELETE FROM todo_needs
              WHERE todo_id = @todo AND needs_todo_id NOT IN (SELECT json_array_elements_text(@wanted::json)) AND ${set}
           )
           INSERT INTO todo_needs (todo_id, needs_todo_id, added_by_session_id, added_by_person_id, added_by_person_name)
           SELECT @todo, value, @session, @personId, @personName FROM json_array_elements_text(@wanted::json) WITH ORDINALITY AS w(value, i) WHERE ${set} ORDER BY i
           ON CONFLICT DO NOTHING`,
        )
        .run({ todo: todo.id, wanted: JSON.stringify(kept), session, personId, personName, by: byParam(by) });
    })();
  }

  /**
   * Both ends of every edge touching these todos, keyed by todo id — one query
   * for a whole board, whichever end of an edge the board holds. A todo with no
   * edge is absent.
   *
   * Two statements however long the list (AFK-721): the edges, then whichever
   * ends the caller did not hand over in `known`, in one read. Each end was a
   * `getTodo` of its own, which on Postgres is a round trip per edge.
   */
  async function needsForTodos(todoIds: string[], known: ListedTodo[] = []): Promise<Map<string, NeedsOf>> {
    const out = new Map<string, NeedsOf>();
    if (todoIds.length === 0) return out;
    const ids = JSON.stringify([...new Set(todoIds)]);
    const rows = (await db
      .prepare(
        `SELECT todo_id, needs_todo_id FROM todo_needs
          WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
             OR needs_todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY created_at, rowid`,
      )
      .all(ids, ids)) as { todo_id: string; needs_todo_id: string }[];
    const todos = await endsOf(rows, known);
    const wanted = new Set(todoIds);
    const entry = (id: string) => {
      let found = out.get(id);
      if (!found) out.set(id, (found = { needs: [], neededBy: [] }));
      return found;
    };
    for (const row of rows) {
      const from = todos.get(row.todo_id);
      const to = todos.get(row.needs_todo_id);
      if (!from || !to) continue;
      if (wanted.has(from.id)) entry(from.id).needs.push(to);
      if (wanted.has(to.id)) entry(to.id).neededBy.push(from);
    }
    return out;
  }

  /** Both ends of these edges as todos: the ones in `known`, and the rest in one read of the list's columns, no body or criteria (AFK-8908). */
  async function endsOf(rows: { todo_id: string; needs_todo_id: string }[], known: ListedTodo[]): Promise<Map<string, ListedTodo>> {
    const todos = new Map<string, ListedTodo>(known.map((t) => [t.id, t]));
    const missing = rows.flatMap((r) => [r.todo_id, r.needs_todo_id]).filter((id) => !todos.has(id));
    for (const [id, todo] of await products.listedTodosByIds(missing)) todos.set(id, todo);
    return todos;
  }

  /**
   * What each of these todos needs, and transitively what each open need
   * needs, keyed by the needing todo's id: the walk the Ready reading makes
   * (`readyClosures`), in one recursive statement plus one read of the todos
   * it reached (AFK-721). It goes on through an open need and stops at a
   * closed one, as the reading does. A todo needing nothing is absent.
   */
  async function needsClosure(todoIds: string[], known: ListedTodo[] = []): Promise<Map<string, ListedTodo[]>> {
    const out = new Map<string, ListedTodo[]>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `WITH RECURSIVE reach(todo_id, needs_todo_id, created_at, rowid) AS (
           SELECT todo_id, needs_todo_id, created_at, rowid FROM todo_needs
            WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           UNION
           SELECT n.todo_id, n.needs_todo_id, n.created_at, n.rowid
             FROM reach r
             JOIN todos t ON t.id = r.needs_todo_id AND t.state = 'open'
             JOIN todo_needs n ON n.todo_id = t.id
         )
         SELECT todo_id, needs_todo_id FROM reach ORDER BY created_at, rowid`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as { todo_id: string; needs_todo_id: string }[];
    const todos = await endsOf(rows, known);
    for (const row of rows) {
      const to = todos.get(row.needs_todo_id);
      if (!to) continue;
      const needs = out.get(row.todo_id) ?? [];
      needs.push(to);
      out.set(row.todo_id, needs);
    }
    return out;
  }

  /**
   * Each start's walk down its needs as edges (AFK-2905), in one statement:
   * every edge `parent` → `id` the walk crosses, with when and by whom it was
   * added, oldest first. It goes on through a closed need, since what a done
   * need needed is part of the work under the start too, but never below one
   * closed as won't do, whose own needs nothing needs any more. An edge back
   * into the start is left out. A start needing nothing is absent.
   */
  async function closureEdges(todoIds: string[]): Promise<Map<string, ClosureEdge[]>> {
    const out = new Map<string, ClosureEdge[]>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `WITH RECURSIVE down(start, parent, id) AS (
           SELECT n.todo_id, n.todo_id, n.needs_todo_id FROM todo_needs n
            WHERE n.todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           UNION
           SELECT d.start, n.todo_id, n.needs_todo_id FROM down d
             JOIN todos t ON t.id = d.id AND (t.state = 'open' OR t.outcome IS DISTINCT FROM 'wont_do')
             JOIN todo_needs n ON n.todo_id = t.id
         )
         SELECT d.start, d.parent, d.id, n.added_at, n.added_by_session_id, n.added_by_person_id, n.added_by_person_name
           FROM down d JOIN todo_needs n ON n.todo_id = d.parent AND n.needs_todo_id = d.id
          WHERE d.id <> d.start
          ORDER BY n.added_at, n.rowid`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as {
      start: string;
      parent: string;
      id: string;
      added_at: string;
      added_by_session_id: string | null;
      added_by_person_id: string | null;
      added_by_person_name: string | null;
    }[];
    for (const r of rows) {
      const adder: NeedAdder | null = r.added_by_session_id
        ? { sessionId: r.added_by_session_id }
        : r.added_by_person_id
          ? { person: { id: r.added_by_person_id, name: r.added_by_person_name ?? "" } }
          : null;
      out.set(r.start, [...(out.get(r.start) ?? []), { parent: r.parent, id: r.id, addedAt: r.added_at, adder }]);
    }
    return out;
  }

  /** One todo's edges, both ways. */
  async function needsOf(todoIdOrRef: string): Promise<NeedsOf> {
    const todo = await requireTodo(todoIdOrRef);
    return (await needsForTodos([todo.id])).get(todo.id) ?? { needs: [], neededBy: [] };
  }

  /** A request's own part (AFK-14295), written in its filing's transaction; nothing for any other hold. */
  async function writeRequestPart(todoId: string, request: TodoRequest | null | undefined): Promise<void> {
    if (request) await db.prepare("UPDATE todos SET request = ?::jsonb WHERE id = ? AND hold = 'request'").run(JSON.stringify(request), todoId);
  }

  /** The team an ask names (AFK-14303), written in its filing's transaction; nothing where it names none. */
  async function writeAskTeam(todoId: string, teamId: string | null | undefined): Promise<void> {
    if (teamId) await db.prepare("UPDATE todos SET ask_team_id = ? WHERE id = ? AND hold = 'ask'").run(teamId, todoId);
  }

  /**
   * File a hold and make the work need it, as one write (AFK-525): an ask, a
   * trust todo, or a linked todo with its issue (AFK-2655) on `productId`,
   * then an edge from each work todo onto it.
   * One transaction, so the ready sweep's tick can never find the work
   * readied with its hold filed but not yet needed. Every work todo is
   * checked before anything is written: it must exist, be open, and not be
   * a hold itself.
   */
  async function fileHold(args: {
    productId: string;
    hold: TodoHold;
    title: string;
    body: string;
    action: string | null;
    check: AskCheck | null;
    /** An ask's wall and the facts behind it (AFK-464); null on a trust todo. */
    working?: AskWorking | null;
    /** An ask's steps (AFK-684), checked by the caller; null on a trust todo. */
    steps?: AskStep[] | null;
    /** When an ask lapses, where the ops manager knows (AFK-684). */
    due?: string | null;
    /** The click op an ask carries (AFK-10219), checked by the caller; null on every other hold. */
    clickOp?: StoredClickOp | null;
    /** A linked todo's issue (AFK-2655); null on an ask or a trust todo, and on a linked todo's claim until its issue is filed. */
    issue?: LinkedIssue | null;
    /** A request's own part (AFK-14295); null on every other hold. */
    request?: TodoRequest | null;
    /** The team an ask names (AFK-14303), checked by the caller; null on every other hold. */
    askTeamId?: string | null;
    /** Run first in the filing's transaction, and throw to file nothing: a linked todo's claim re-counts its caps here (AFK-2655). */
    before?: () => Promise<void>;
    filedBy: TodoFiledBy;
    forTodos: string[];
    /** The one open Ask `forTodos` may name, by id (AFK-14300): a request a filing session writes for it, which the Ask alone needs. */
    forAsk?: string;
  }): Promise<{ hold: Todo; work: Todo[] }> {
    // The checks of the work sit inside the transaction: a close between
    // them and the write would leave a hold on closed work.
    return db.transaction(async () => {
      await args.before?.();
      const found = await products.todosByKeys(args.forTodos);
      const work: Todo[] = [];
      for (const ref of args.forTodos) {
        work.push(holdableWork(found.get(ref), ref, args.forAsk));
      }
      const filed = await products.createTodo(args.productId, args.title, args.filedBy, args.body);
      let hold = (await products.setTodoHold(filed.id, args.hold, args.action, args.check, args.working ?? null, args.steps ?? null, args.due ?? null, args.clickOp ?? null))!;
      if (args.issue) hold = (await products.setTodoIssue(args.filedBy.part ? BY_PLATFORM : bySessionOr(args.filedBy.sessionId, args.filedBy.person), filed.id, args.issue))!;
      await writeRequestPart(filed.id, args.request);
      await writeAskTeam(filed.id, args.askTeamId);
      // Each work todo needs the hold: one statement for them all (AFK-727),
      // added by whoever filed it (AFK-2904).
      if (work.length > 0) {
        await db
          .prepare(
            `INSERT INTO todo_needs (todo_id, needs_todo_id, added_by_session_id, added_by_person_id, added_by_person_name)
             SELECT value, ?, ?, ?, ? FROM json_array_elements_text(?::json) WITH ORDINALITY AS w(value, i) ORDER BY i
             ON CONFLICT DO NOTHING`,
          )
          .run(filed.id, ...adderOf({ sessionId: args.filedBy.sessionId, person: args.filedBy.person }), JSON.stringify(work.map((t) => t.id)));
      }
      return { hold, work };
    })();
  }

  /**
   * Close an open ask won't do in favour of an open request on its client
   * (AFK-14303), as one transaction: the request's row and the ask's held
   * FOR UPDATE and read open again, the open work waiting on the ask brought
   * to need the request and taken off the ask, what superseded it kept on
   * `ask_superseded` with its line on the body, and the ask closed. A close
   * of either between the caller's reads and this one is refused here, with
   * nothing written. The closed ask, and what superseded it.
   */
  async function supersedeAsk(args: { askId: string; requestRef: string; by: TodoActor | null; closedBy: string | null; line: (s: AskSuperseded) => string }): Promise<{ todo: Todo; superseded: AskSuperseded }> {
    return db.transaction(async () => {
      const { ask, request, team } = await supersedeRows(args.askId, args.requestRef);
      const superseded = { requestRef: request.ref, team };
      await db
        .prepare(
          `INSERT INTO todo_needs (todo_id, needs_todo_id, added_by_session_id, added_by_person_id, added_by_person_name)
           SELECT n.todo_id, ?, ?, ?, ? FROM todo_needs n JOIN todos w ON w.id = n.todo_id AND w.state = 'open' WHERE n.needs_todo_id = ? AND ${BY_SET}
           ON CONFLICT DO NOTHING`,
        )
        .run(request.id, ...adderOf(adderOfActor(args.by)), ask.id, byParam(args.by));
      await db.prepare(`DELETE FROM todo_needs n USING todos w WHERE n.needs_todo_id = ? AND w.id = n.todo_id AND w.state = 'open' AND ${BY_SET}`).run(ask.id, byParam(args.by));
      await db.prepare(`UPDATE todos SET ask_superseded = ?::jsonb WHERE id = ? AND ${BY_SET}`).run(JSON.stringify(superseded), ask.id, byParam(args.by));
      await products.appendTodoBody(args.by, ask.id, args.line(superseded));
      const todo = (await products.setTodoState(args.by, ask.id, "closed", "wont_do", args.closedBy, null, false))!;
      return { todo, superseded };
    })();
  }

  /** The ask and the request a supersede reads, each row held FOR UPDATE and read open again, and the request's team by name; refused otherwise. */
  async function supersedeRows(askId: string, requestRef: string): Promise<{ ask: { id: string; ref: string }; request: { id: string; ref: string }; team: string }> {
    const lock = "SELECT t.id, t.ref, t.state, p.client_id, t.request->>'teamId' AS team_id FROM todos t JOIN products p ON p.id = t.product_id WHERE t.hold = ? AND (t.id = ? OR t.ref = ?) FOR UPDATE OF t";
    type Row = { id: string; ref: string; state: string; client_id: string; team_id: string | null };
    const ask = (await db.prepare(lock).get("ask", askId, askId)) as Row | undefined;
    if (ask?.state !== "open") throw new Error(`superseded_by closes an open ask, and ${ask?.ref ?? "this todo"} is not one`);
    const request = (await db.prepare(lock).get("request", requestRef, requestRef.toUpperCase())) as Row | undefined;
    if (!request) throw new Error(`${requestRef} is not a request: superseded_by takes the ref of the request file_request filed in the ask's place`);
    if (request.state !== "open") throw new Error(`${request.ref} is closed, and only an open request takes over the work waiting on ${ask.ref}`);
    if (request.client_id !== ask.client_id) throw new Error(`${request.ref} is on another client's product than ${ask.ref}`);
    const team = (await db.prepare("SELECT name FROM teams WHERE id = ?").get(request.team_id)) as { name: string } | undefined;
    if (!team) throw new Error(`${request.ref} names a team that is gone`);
    return { ask, request, team: team.name };
  }

  /**
   * Every open todo waiting down the needs graph from each of these todos,
   * however deep, nearest first and each once, keyed by the start's id: the
   * reverse of `needsClosure`, for the Inbox's *Behind it* (AFK-1021). It goes
   * on through an open todo, iced ones included, and stops at a closed one. A
   * start nothing waits on is absent.
   */
  async function dependentsClosure(todoIds: string[]): Promise<Map<string, ListedTodo[]>> {
    const out = new Map<string, ListedTodo[]>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `WITH RECURSIVE down(start, id) AS (
           SELECT n.needs_todo_id, n.todo_id FROM todo_needs n
             JOIN todos t ON t.id = n.todo_id AND t.state = 'open'
            WHERE n.needs_todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           UNION
           SELECT d.start, n.todo_id FROM down d
             JOIN todo_needs n ON n.needs_todo_id = d.id
             JOIN todos t ON t.id = n.todo_id AND t.state = 'open'
         )
         SELECT d.start, n.needs_todo_id AS parent, d.id FROM down d
           JOIN todo_needs n ON n.todo_id = d.id
          ORDER BY n.created_at, n.rowid`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as DownRow[];
    const todos = await products.listedTodosByIds([...new Set(rows.map((r) => r.id))]);
    for (const [start, ids] of nearestFirst(rows)) {
      out.set(start, ids.flatMap((id) => (todos.has(id) ? [todos.get(id)!] : [])));
    }
    return out;
  }
  return { waitLoopProblem, standingWaitLoops, waitChainEdges, addTodoNeed, addTodoNeeds, addNeedsWhereNoLoop, parkTodoNeed, needsSinceStart, removeTodoNeed, setTodoNeeds, needsForTodos, needsClosure, closureEdges, dependentsClosure, needsOf, fileHold, supersedeAsk };
}
export type Needs = ReturnType<typeof makeNeeds>;
