/**
 * The e2e board's long words (AFK-10684), for `long-words.still.spec.ts`:
 * the product *Long words*, whose epic was created by an exploration with a
 * name of 154 characters, holding a todo whose title opens with a
 * 65-character path, with a design on that todo; and *Long words team*, a
 * product afk doesn't manage, whose Overview the still reads.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";
import { BY_HUMAN, BY_PLATFORM } from "../src/lib/domain/todos";
import { hashOf } from "../src/lib/designs";

export const LONG_PRODUCT = "Long words";
export const LONG_TEAM = "Long words team";
export const LONG_PATH = "deploy/cell/chart/templates/session-pods-forwarder-admission.yaml";
export const LONG_TITLE = `${LONG_PATH} refuses a pod with no forwarder`;
export const LONG_SESSION =
  "Why the kitchen printers drop an order ticket when two tills print at once, and whether the queue in front of them should hold each ticket until it prints";

export async function seedLongWords(connection: ReturnType<typeof openConnection>, clientId: string): Promise<void> {
  const store = storeOver(connection);
  const product = await store.createProduct(LONG_PRODUCT, { clientId, ask: "Holds titles and names longer than a phone's line (AFK-10684).", todoPrefix: "LWD" });
  const exploration = await store.createSession("product", product.id, LONG_SESSION);
  await store.setSessionStatus(exploration.id, "ended");
  const epic = await store.createEpic({ productId: product.id, title: "The kitchen's printers", creatorSessionId: exploration.id });
  const todo = await store.createTodo(product.id, LONG_TITLE, BY_HUMAN);
  await store.setTodoEpic(BY_PLATFORM, todo.id, epic.id);
  // Dated, so no sweep starts it on this board.
  await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, "2099-01-01");
  const board = Buffer.from("<!doctype html><title>Refusal</title><p>The forwarder refuses the pod.</p>\n");
  await store.publishDesign({
    owner: { todoId: todo.id },
    manifest: { title: "The forwarder's refusal", boards: [{ file: "refusal.html", title: "Refusal", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [{ path: "refusal.html", hash: hashOf(board), mediaType: "text/html", bytes: board }],
    note: "The first.",
    sessionId: exploration.id,
  });
  await store.createProduct(LONG_TEAM, { clientId, managed: false, todoPrefix: "LWT" });
}
