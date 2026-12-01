import * as storeProducts from "./store/bound/products";
import * as storeSpend from "./store/bound/spend";
import { accountAtLevel } from "./session-pick";
import { bodyAsFiled, classifyLater, wireClassifier } from "./todo-kind";
import { readWaitsLater, wireWaitReader } from "./todo-waits";
import { wireTodoReaders } from "./todo-readers";

/**
 * Wires a todo's two readers to the board (AFK-5227): its kind
 * (`todo-kind.ts`, AFK-3404) and its waits (`todo-waits.ts`, AFK-3166), each
 * handed the store it reads and writes, and the todo writes' wrappers
 * (`store/bound/todo-writes.ts`) handed both through `todo-readers.ts`. Loading this module wires them, so
 * `instrumentation.ts` loads it first, before anything files.
 *
 * Above the store, so the store loads neither reader, nor the account pick
 * and the CLI's environment they load. A script that drives a reader
 * directly is wired to nothing and so writes nothing, which is the declined
 * scope of AFK-319 made structural.
 */

/** The account a product's reader calls run on (AFK-2754): null where its whole pool is held, and the call is skipped. */
const accountForProduct = async (productId: string, model?: string) => await accountAtLevel({ kind: "product", id: productId }, { model });

wireClassifier({
  getTodo: storeProducts.getTodo,
  getProduct: storeProducts.getProduct,
  setTodoReading: storeProducts.setTodoReading,
  // A closed todo as filed (AFK-3404): its filer's call, else its body cut before the dated lines added since.
  filedText: async (todo) =>
    (todo.creatorSessionId ? await storeProducts.filedCall(todo.creatorSessionId, todo.id, todo.createdAt) : null) ??
    { title: todo.title, body: bodyAsFiled(todo.body) },
  unread: () => storeProducts.todosUnreadForKind(),
  // What the classification cost, on the same seam (AFK-319).
  recordClassifierSpend: storeSpend.recordClassifierSpend,
  accountForProduct,
});

// What a todo's proof will wait for (AFK-3166), read on the same writes as its kind, through the same kind of seam.
wireWaitReader({
  getTodo: storeProducts.getTodo,
  getProduct: storeProducts.getProduct,
  setWaitReading: storeProducts.setWaitReading,
  recordClassifierSpend: storeSpend.recordClassifierSpend,
  accountForProduct,
  unread: () => storeProducts.todosUnreadForWaits(),
});

wireTodoReaders({ classify: classifyLater, readWaits: readWaitsLater });
