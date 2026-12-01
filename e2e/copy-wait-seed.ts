/**
 * The e2e board's Do parked on its own sandbox copy (AFK-10914), for
 * `copy-wait.still.spec.ts`: the product *Waits on its copy*, whose one
 * todo is on Activity with its Do ended and parked on its kind copy, which
 * is second in the sandbox's queue in the setting `full_copies`. The copy
 * ahead of it is held by a part, and both are given a try far off, so
 * neither the full copies' clock nor the park sweep moves them on this
 * board.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";
import { BY_HUMAN, BY_PLATFORM } from "../src/lib/domain/todos";

export const COPY_WAIT_PRODUCT = "Waits on its copy";
export const COPY_WAIT_TODO = "Receipts print through the till's own printer";

export async function seedCopyWait(connection: ReturnType<typeof openConnection>, clientId: string): Promise<{ productId: string; todoId: string }> {
  const store = storeOver(connection);
  const product = await store.createProduct(COPY_WAIT_PRODUCT, { clientId, ask: "Holds a Do parked on its own kind copy in the sandbox (AFK-10914).", todoPrefix: "CPW" });
  const todo = await store.createTodo(product.id, COPY_WAIT_TODO, BY_HUMAN);
  await store.setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const session = await store.createSession("todo", todo.id, "Do", "do");
  await store.setSessionStatus(session.id, "ended");
  const later = "2099-01-01T00:00:00.000Z";
  const copy = (group: string, holder: string, requestedAt: string) => ({
    group,
    product: product.id,
    ref: todo.ref,
    holder,
    sha: "0".repeat(40),
    name: "kind",
    nodes: "one",
    kind: { memoryGiB: 16, cpus: 6 },
    state: "queued",
    step: "queued",
    output: "",
    requestedAt,
    nextTryAt: later,
  });
  const ahead = copy("afk-tw-cpw-0-kind", "part:e2e", "2026-11-26T00:00:00.000Z");
  const mine = copy(`afk-tw-${todo.ref.toLowerCase()}-kind`, `session:${session.id}`, "2026-11-26T01:00:00.000Z");
  await store.setSettingQuietly("full_copies", JSON.stringify({ [ahead.group]: ahead, [mine.group]: mine }));
  await store.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "copy", group: mine.group, name: "kind", state: "queued", place: 2 }, why: "parked by afk after an hour of waiting" });
  return { productId: product.id, todoId: todo.id };
}
