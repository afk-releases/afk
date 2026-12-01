import { listOpenClientQuestions, listOpenDeferredQuestions } from "./store/bound/deferred-questions";
import { knownTodoPrefixes } from "./store/bound/identity";
import { getTodo, listOpenTodosForProduct } from "./store/bound/products";
import type { DeferredQuestion } from "./domain/cards";
import type { ListedTodo, Todo } from "./domain/todos";
import type { AskQuestionSpec, StoreCheck } from "./question-types";
import { normalizeRef, refPattern } from "./refs";
import { callerFor, mayRead, placeOf } from "./reach";
export type { StoreCheck } from "./question-types";

/** How many stored questions the check lists; the rest are counted. */
export const STORED_SHOWN = 20;
/** A stored question's text is cut to this, enough to recognise it. */
const QUESTION_SHOWN = 240;

/** The batch's own words, where a ref it names would be. */
export function batchText(questions: AskQuestionSpec[]): string {
  return questions
    .flatMap((q) => [q.header ?? "", q.question, ...q.options.flatMap((o) => [o.label, o.description ?? ""])])
    .join("\n");
}

/** Every distinct ref the text names, uppercased, in the order first named. */
export function refsNamed(text: string, prefixes: readonly string[]): string[] {
  return [...new Set([...text.matchAll(refPattern(prefixes))].map((m) => normalizeRef(m[0])))];
}

const cut = (s: string): string => (s.length > QUESTION_SHOWN ? `${s.slice(0, QUESTION_SHOWN - 1)}…` : s);

/** The check from what was read — the store-free half, which the suite drives. */
export function composeStoreCheck(
  open: Pick<ListedTodo, "ref" | "title" | "hold">[],
  waiting: Pick<DeferredQuestion, "header" | "question" | "sessionId" | "todoId">[],
  askers: Map<string, string>,
  named: Pick<Todo, "ref" | "title" | "state" | "outcome">[],
  sessionId: string,
): StoreCheck {
  const newest = [...waiting].reverse();
  return {
    asks: open.filter((t) => t.hold === "ask").map((t) => ({ ref: t.ref, title: t.title })),
    stored: newest.slice(0, STORED_SHOWN).map((q) => ({
      header: q.header,
      question: cut(q.question),
      asker: q.todoId ? (askers.get(q.todoId) ?? null) : null,
      yours: q.sessionId === sessionId,
    })),
    storedMore: Math.max(0, newest.length - STORED_SHOWN),
    named: named.map((t) => ({ ref: t.ref, title: t.title, state: t.state, outcome: t.outcome ?? null })),
  };
}

/** Read and compose the check for this session's batch on its product. */
export async function storeCheck(productId: string, sessionId: string, questions: AskQuestionSpec[]): Promise<StoreCheck> {
  const [open, waiting, prefixes] = await Promise.all([
    listOpenTodosForProduct(productId),
    listOpenDeferredQuestions(productId),
    knownTodoPrefixes(),
  ]);
  const askers = new Map<string, string>();
  for (const id of new Set(waiting.map((q) => q.todoId).filter((id): id is string => !!id))) {
    const todo = await getTodo(id);
    if (todo) askers.set(id, todo.ref);
  }
  const named = await todosNamed(questions, prefixes, sessionId, productId);
  return composeStoreCheck(open, waiting, askers, named, sessionId);
}

/**
 * The check for a client session's batch (AFK-8606): the questions already
 * waiting at its client and the todos the batch names. A client has no
 * todos of its own, so no asks.
 */
export async function clientStoreCheck(clientId: string, sessionId: string, questions: AskQuestionSpec[]): Promise<StoreCheck> {
  const [waiting, prefixes] = await Promise.all([listOpenClientQuestions(clientId), knownTodoPrefixes()]);
  return composeStoreCheck([], waiting, new Map(), await todosNamed(questions, prefixes, sessionId), sessionId);
}

/**
 * The todos a batch names, only those the asker may read, as read_todo
 * gates it (AFK-1616): another client's todo without a grant is left out,
 * never named back.
 */
async function todosNamed(questions: AskQuestionSpec[], prefixes: readonly string[], sessionId: string, productId?: string): Promise<Todo[]> {
  const caller = await callerFor(sessionId, productId);
  const named: Todo[] = [];
  for (const ref of refsNamed(batchText(questions), prefixes)) {
    const todo = await getTodo(ref);
    if (todo && (await mayRead(caller, await placeOf({ productId: todo.productId }), { what: `Named todo ${todo.ref} in a store check` }))) named.push(todo);
  }
  return named;
}
