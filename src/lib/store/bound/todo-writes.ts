import { productsArea } from "./products";
import { needsArea } from "./needs";
import { deliveryLeadArea } from "./delivery-lead";
import { defaultOwnersArea } from "./default-owners";
import type { Store } from "..";
import type { Todo, TodoActor, TodoFiledBy } from "../../domain/todos";
// One direction only: the readers are set from above (`todo-readers-wire.ts`),
// so the store loads neither them nor what they load (AFK-5227).
import { askTodoReaders } from "../../todo-readers";
import { log } from "../../log";

// The wrappers over the store's todo writes, which every surface that files,
// edits or closes a todo comes through (AFK-5228: the façade's, moved here so an
// importer takes them without the whole store). The store methods beneath
// them are withheld from the bindings, kept under their own name here.
const storeTodos = {
  getTodo: productsArea.getTodo,
  createTodo: productsArea.createTodo,
  inFiling: productsArea.inFiling,
  updateTodo: productsArea.updateTodo,
  writeTodoText: productsArea.writeTodoText,
  appendTodoBody: productsArea.appendTodoBody,
  fileHold: needsArea.fileHold,
  supersedeAsk: needsArea.supersedeAsk,
  setTodoState: productsArea.setTodoState,
  closeAskByCheck: productsArea.closeAskByCheck,
  expireUpkeepTodo: deliveryLeadArea.expireUpkeepTodo,
  holdScoredTodo: deliveryLeadArea.holdScoredTodo,
};

/* ---------------------------------------------------------------------------
 * Classifying a todo
 *
 * `createTodo` and `updateTodo` are wrapped here rather than exported
 * straight off the store, so that every surface which files or edits a todo
 * asks for its kind and its waits without having to remember to: the board's
 * text box, `add_todo`, `update_todo` and `edit_todo` all come through this
 * module. A surface arriving next month gets the behaviour for free, which
 * is the whole reason the seam is here and not in the routes.
 *
 * Only a filing and an edit of the title or body ask (AFK-3404). afk's own
 * appended dated lines (`appendTodoBody`) don't, since they say what
 * happened rather than what the work is, and were about a third of the
 * kind calls; nor does an ask or a trust todo (`fileHold`), which wears its
 * hold's mark and is never read.
 *
 * The store itself is left alone: it is what the tests and the backfill
 * script open directly, and spawning a CLI is not something an `INSERT`
 * should do. The wrappers ask the readers through `todo-readers.ts`, a seam
 * `todo-readers-wire.ts` sets at boot, so this module loads neither reader
 * (AFK-5227).
 * ------------------------------------------------------------------------- */

/**
 * A session's filing takes that session's owner (AFK-1040): a Do's todo's,
 * an exploration's starter. Where nobody owns the session, as a role's own
 * mostly isn't, it takes the product's default owner, or nobody where the
 * product names none (AFK-13838). A filing that names its owner, a person's
 * and a part's are left as they are.
 */
async function ownedFiling(productId: string, filedBy: TodoFiledBy): Promise<TodoFiledBy> {
  if (filedBy.owner !== undefined || filedBy.creator !== "agent" || !filedBy.sessionId) return filedBy;
  return { ...filedBy, owner: await defaultOwnersArea.filingOwnerOf(filedBy.sessionId, productId) };
}

/** File a todo, and ask what it is. */
export async function createTodo(
  ...args: Parameters<Store["createTodo"]>
): ReturnType<Store["createTodo"]> {
  const [productId, title, filedBy, ...rest] = args;
  args = [productId, title, await ownedFiling(productId, filedBy), ...rest];
  const todo = await storeTodos.createTodo(...args);
  askTodoReaders(todo.id);
  return todo;
}

/**
 * File a todo with what it is filed with (AFK-3142): `also` writes its
 * needs, epic, incident, wait and milestone in the filing's own transaction,
 * so the history's filing entry carries them, and the todo is asked what it
 * is once that has committed. `also` makes store writes alone; null where
 * there is nothing to fold in.
 */
export async function createTodoWith<T>(
  args: Parameters<Store["createTodo"]>,
  also: ((todo: Todo) => Promise<T>) | null,
): Promise<{ todo: Todo; also: T | null }> {
  const [productId, title, filedBy, ...rest] = args;
  args = [productId, title, await ownedFiling(productId, filedBy), ...rest];
  // A filing with nothing to fold in is its one INSERT, with no transaction.
  const filed = also
    ? await storeTodos.inFiling(async () => {
        const todo = await storeTodos.createTodo(...args);
        return { todo, also: await also(todo) };
      })
    : { todo: await storeTodos.createTodo(...args), also: null };
  askTodoReaders(filed.todo.id);
  return filed;
}

/**
 * File an ask or trust todo with the work's need on it (AFK-582). Not read
 * for a kind or its waits (AFK-3404): a hold wears its own mark.
 */
export async function fileHold(
  ...args: Parameters<Store["fileHold"]>
): ReturnType<Store["fileHold"]> {
  return await storeTodos.fileHold(await ownedHold(args[0]));
}

/** An ask or trust todo takes its owner as any session's filing does (AFK-13838): an ask goes to that owner where they are an Admin. */
async function ownedHold(args: Parameters<Store["fileHold"]>[0]): Promise<Parameters<Store["fileHold"]>[0]> {
  return { ...args, filedBy: await ownedFiling(args.productId, args.filedBy) };
}

/**
 * `fileHold` without its classification, for a caller filing inside a store
 * transaction (AFK-3547's first draft): `classifyLater`'s timer would keep
 * the transaction's context and run its statements on the ended
 * transaction's handle, so the caller classifies once it has committed.
 */
export async function fileHoldUnclassified(
  ...args: Parameters<Store["fileHold"]>
): ReturnType<Store["fileHold"]> {
  return await storeTodos.fileHold(await ownedHold(args[0]));
}

/**
 * Edit a todo, and re-ask what it is when the words changed.
 *
 * Title as well as body: on this board the title is very often the whole
 * thought — 85 of the 303 rows the corpus classified are a sentence and
 * nothing more — so a body-only trigger would sit on an answer judged from
 * words that are gone. A no-op save asks nothing.
 */
export async function updateTodo(
  by: TodoActor | null,
  id: string,
  patch: { title?: string; body?: string },
  { ifBody }: { ifBody?: string } = {},
): ReturnType<Store["updateTodo"]> {
  const { todo, changed } = await storeTodos.writeTodoText(by, id, patch, { ifBody });
  if (todo && changed) {
    askTodoReaders(todo.id);
    await todoEdited(todo, editorOf(by));
  }
  return todo;
}

/**
 * Append a line to a todo's body in one statement (AFK-654). A line is the
 * platform's unless `by` says otherwise. It asks nothing of the readers
 * (AFK-3404): a dated line says what happened, not what the work is.
 */
export async function appendTodoBody(
  by: TodoActor | null,
  id: string,
  text: string,
): Promise<Awaited<ReturnType<Store["appendTodoBody"]>>> {
  const result = await storeTodos.appendTodoBody(by, id, text);
  if (result) await todoEdited(result, editorOf(by));
  return result;
}

/* ---------------------------------------------------------------------------
 * An edit tells the todo's live Do (AFK-2732)
 *
 * A Do's briefing quotes its todo as it stood at its start, so an edit made
 * while it runs is told to it. Every change of a todo's words comes through
 * the two writes above — a session's update_todo or edit_todo, the
 * platform's dated lines — so the seam is here, as the close's is below, and
 * an edit path added later, a person's included, gets it for free.
 * The store's own appends on an open ask (hand back, send back, close by
 * check) stay outside: an ask has no Do.
 * ------------------------------------------------------------------------- */

/** Who changed a todo's words: a session by its id, a person by name, or null for the platform. */
export type TodoEditor = { session: string } | { person: string } | null;

/** The editor a Do is told of, from who wrote the edit (AFK-3142): afk's own lines are the platform's. */
function editorOf(by: TodoActor | null): TodoEditor {
  return by?.kind === "session" ? { session: by.sessionId } : by?.kind === "person" ? { person: by.person.name } : null;
}

/** What the session manager leaves for an edit to call. */
export type TodoEditedHook = (todo: Todo, by: TodoEditor) => Promise<void>;

async function todoEdited(todo: Todo, by: TodoEditor): Promise<void> {
  try {
    await (globalThis as unknown as { __afkOnTodoEdited?: TodoEditedHook }).__afkOnTodoEdited?.(todo, by);
  } catch (e) {
    // The edit has landed whatever becomes of telling its Do.
    log.error("db", `could not tell ${todo.ref}'s Do of its edit`, e);
  }
}

/* ---------------------------------------------------------------------------
 * Closing a todo ends its live Dos (AFK-804)
 *
 * A Do's own `close_todo` always ended it. Every other close — another
 * session's `close_todo`, the todo pane, the bulk close, an ask closed by its
 * check — ended nothing, and a Do left idle on a closed todo held a Do slot
 * for as long as it lived, its card gone from Activity. Every close comes
 * through one of the two writes below, so the seam is here rather than in
 * the callers, and a close path added later gets it for free.
 *
 * This module cannot import the session manager, which imports it, so the
 * manager leaves its hook on `globalThis` as it loads. A process that never
 * loaded it has no live sessions to end.
 * ------------------------------------------------------------------------- */

/** What the session manager leaves for a close to call: `closedBy` as the todo records it. */
export type TodoClosedHook = (todo: Todo, closedBy: string | null) => Promise<void>;

async function todoClosed(todo: Todo, closedBy: string | null): Promise<void> {
  try {
    await (globalThis as unknown as { __afkOnTodoClosed?: TodoClosedHook }).__afkOnTodoClosed?.(todo, closedBy);
  } catch (e) {
    // The close has landed whatever becomes of a session; it is not undone.
    log.error("db", `could not end the live Dos on ${todo.ref} after its close`, e);
  }
}

/** Open or close a todo; a close ends the todo's live Dos (AFK-804). */
export async function setTodoState(
  ...args: Parameters<Store["setTodoState"]>
): Promise<Awaited<ReturnType<Store["setTodoState"]>>> {
  const todo = await storeTodos.setTodoState(...args);
  if (todo && args[2] === "closed") await todoClosed(todo, args[4] ?? null);
  return todo;
}

/** Close an open ask won't do in favour of an open request, in one transaction (AFK-14303); its close ends the ask's live Dos, as any close does. */
export async function supersedeAsk(...args: Parameters<Store["supersedeAsk"]>): ReturnType<Store["supersedeAsk"]> {
  const closed = await storeTodos.supersedeAsk(...args);
  await todoClosed(closed.todo, args[0].closedBy);
  return closed;
}

/** Close a todo below upkeep's floor (AFK-2930); a close ends the todo's live Dos (AFK-804). */
export async function expireUpkeepTodo(
  ...args: Parameters<Store["expireUpkeepTodo"]>
): Promise<Awaited<ReturnType<Store["expireUpkeepTodo"]>>> {
  const closed = await storeTodos.expireUpkeepTodo(...args);
  if (closed) {
    const todo = await storeTodos.getTodo(args[1]);
    if (todo) await todoClosed(todo, args[4]);
  }
  return closed;
}

/** Close a todo the Delivery lead's score holds below upkeep's floor (AFK-7258); a close ends the todo's live Dos (AFK-804). */
export async function holdScoredTodo(
  ...args: Parameters<Store["holdScoredTodo"]>
): Promise<Awaited<ReturnType<Store["holdScoredTodo"]>>> {
  const closed = await storeTodos.holdScoredTodo(...args);
  if (closed) {
    const todo = await storeTodos.getTodo(args[1]);
    if (todo) await todoClosed(todo, args[3]);
  }
  return closed;
}

/** Close an ask by its check; a close ends the todo's live Dos (AFK-804). */
export async function closeAskByCheck(
  ...args: Parameters<Store["closeAskByCheck"]>
): Promise<Awaited<ReturnType<Store["closeAskByCheck"]>>> {
  const closed = await storeTodos.closeAskByCheck(...args);
  if (closed) {
    const todo = await storeTodos.getTodo(args[1]);
    if (todo) await todoClosed(todo, args[4]?.closedBy ?? "check");
  }
  return closed;
}
