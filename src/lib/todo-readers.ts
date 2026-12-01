/**
 * The readers a filing or an edit of a todo's words asks (AFK-3404): its
 * kind (`todo-kind.ts`) and its waits (`todo-waits.ts`). The todo writes' wrappers (`store/bound/todo-writes.ts`)
 * ask them through this seam, declared below the store and set from above
 * by `todo-readers-wire.ts`, so the store loads neither reader nor what
 * they load (AFK-5227). `instrumentation.ts` loads the wiring before
 * anything files.
 *
 * Kept on `globalThis`, as each reader's own board and queue are: Next
 * bundles a module once per bundle, and one wiring at boot serves every
 * bundle of the server. A process that never wired it, a script or a test,
 * asks nothing, as the readers themselves do nothing under Vitest.
 */

/** What a filing or an edit asks: each schedules its reading and returns at once. */
export interface TodoReaders {
  classify: (todoId: string) => void;
  readWaits: (todoId: string) => void;
}

const g = globalThis as unknown as { __afkTodoReaders?: TodoReaders };

/** Set the readers, once at boot (`todo-readers-wire.ts`). */
export function wireTodoReaders(readers: TodoReaders): void {
  g.__afkTodoReaders = readers;
}

/** Whether this process has its readers wired. */
export function todoReadersWired(): boolean {
  return g.__afkTodoReaders !== undefined;
}

/** Ask both readers of a todo whose words were filed or changed. */
export function askTodoReaders(todoId: string): void {
  g.__afkTodoReaders?.classify(todoId);
  g.__afkTodoReaders?.readWaits(todoId);
}
