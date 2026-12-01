import { currentDeckForProduct } from "./store/bound/decks";
import { epicsByIds } from "./store/bound/epics";
import { needsForTodos } from "./store/bound/needs";
import { claimReadinessWake, deferReadiness, getProduct, getTodo, listProducts, listReadinessDeferred, listReadinessPending, markReadinessChecked, restoreReadinessWake } from "./store/bound/products";
import { appendTodoBody } from "./store/bound/todo-writes";
import { type Product } from "./domain/products";
import { READINESS_CHECK_WAKE_LABEL } from "./domain/sessions";
import { type Epic, type ListedTodo, type Todo, BY_PLATFORM } from "./domain/todos";
import { readinessCheckWakeTask, readinessCheckedMessage } from "./wakes";
import { clickOpsFacts } from "./click-ops-switch";
import { roleWakes } from "./role-wakes";
import { toldHow } from "./told-how";
import { askStepsOf, flattenFences } from "./holds";
import { carryingActs } from "./clock";

/**
 * The readiness check (AFK-527, part 3 of AFK-522's plan; Decided 2 and 3).
 * What a todo needs from outside a session is predicted before its Do
 * starts, so the user meets it in the Inbox rather than on a card
 * mid-build: the ops manager reads the todo's Setup line and criteria
 * against the accepted Ops policy and files the asks and trust todos it
 * needs (`file_ask`, `file_trust`, AFK-525), which hold the work and reach
 * the Inbox by themselves (AFK-687).
 *
 * **Where it applies.** A product that holds a sitting (its product manager
 * is on) and has an ops manager to run the check. Elsewhere there is nowhere
 * to collect a need and nobody to predict it, so nothing waits.
 *
 * **The gate.** `readinessCheckedAt` is the check's stamp, and the ready
 * sweep starts nothing placed without it. A stamp rather than a message's
 * timing, so readying and the check cannot race the sweep's tick. A hand
 * Start is never gated: it is deliberate, as with iced and scheduled.
 *
 * **The ask.** Entering the order asks by itself, whoever places it — the
 * sweep stamps the ask on whatever it finds there unchecked (AFK-1184); the
 * product manager asks ahead of placing at assembly (`check_readiness`), so
 * what the check finds is on that deck. The platform sends the ops manager the ask —
 * a message where it is live, an unattended wake where it is not — from the
 * ready sweep's tick, and sends it again `READINESS_RETRY_MS` later for any
 * todo still unchecked, since a refused wake or a session that ended without
 * `record_readiness` would otherwise hold the work for good.
 *
 * **Deferral** (AFK-1677). A todo whose needs can only be filed once one of
 * its needs delivers — a trust about a credential that need will choose —
 * would be listed, and asked about, every `READINESS_RETRY_MS` with nothing
 * to file. `defer_readiness` leaves it out of the check while that need is
 * open and still a need, stamping nothing, so the sweep still starts nothing;
 * once the need closes, done or won't do, or the edge is cut, or its criteria
 * are rewritten, it is listed again, and asked about at the next tick, its
 * last ask being long past.
 */

/** How long after an ask went unanswered the platform sends it again. */
export const READINESS_RETRY_MS = 3 * 60 * 60 * 1000;

/** Whether this product checks readiness before a Do starts: it holds a sitting, and has an ops manager to check. */
export function checksReadiness(product: Pick<Product, "rolesOn">): boolean {
  return product.rolesOn.includes("product_manager") && product.rolesOn.includes("ops_manager");
}

/** Whether this todo waits on its readiness check before the sweep may start it. A hold is never work, so never checked. */
export function awaitingReadiness(
  todo: Pick<Todo, "hold" | "readinessCheckedAt">,
  product: Pick<Product, "rolesOn"> | null,
): boolean {
  return todo.hold === null && todo.readinessCheckedAt === null && !!product && checksReadiness(product);
}

/** What this todo closes against: its own criteria, or its epic's where it has none. */
function acceptanceOf(todo: Todo, epic: Epic | undefined): { acceptance: string | null; acceptanceFrom?: "epic" } {
  if (todo.acceptance) return { acceptance: todo.acceptance };
  return epic?.acceptance ? { acceptance: epic.acceptance, acceptanceFrom: "epic" } : { acceptance: null };
}

/**
 * The open asks and trust todos each of these todos already needs, keyed by
 * todo id, in two statements for the lot (AFK-728): the edges, and the needs
 * they end on.
 */
async function openHoldsOf(todos: Todo[]): Promise<Map<string, ListedTodo[]>> {
  const edges = await needsForTodos(todos.map((t) => t.id), todos);
  return new Map(todos.map((t) => [
    t.id,
    (edges.get(t.id)?.needs ?? []).filter((n) => n.hold !== null && n.state === "open"),
  ]));
}

/**
 * Why a product that checks no readiness lists nothing and stamps nothing
 * (AFK-921): its placed todos are never held for a check, so listing them
 * would read as work waiting on the ops manager that nothing waits on.
 */
export const READINESS_NOT_CHECKED =
  "This product has no product manager on, so it holds no sitting and nothing checks readiness here: placed work starts once its needs are met, unchecked, and nothing waits on you.";

/**
 * `read_readiness`' answer: every todo of this product waiting on its check,
 * with what the check reads — or, on a product that checks no readiness,
 * none, and why.
 */
export async function readinessView(productId: string) {
  const product = await getProduct(productId);
  if (!product || !checksReadiness(product)) return { todos: [], why: READINESS_NOT_CHECKED };
  const pending = await listReadinessPending(productId);
  const [holds, epics] = await Promise.all([
    openHoldsOf(pending),
    epicsByIds(pending.flatMap((t) => (t.epicId ? [t.epicId] : []))),
  ]);
  const todos = pending.map((t) => ({
    ref: t.ref,
    title: t.title,
    ...acceptanceOf(t, t.epicId ? epics.get(t.epicId) : undefined),
    body: t.body,
    holds: (holds.get(t.id) ?? []).map((h) => ({
      ref: h.ref,
      hold: h.hold,
      title: h.title,
      ...(h.hold === "ask" ? { steps: askStepsOf(h).map((s) => flattenFences(s.text)) } : {}),
    })),
  }));
  const deferred = await listReadinessDeferred(productId);
  return deferred.length > 0 ? { todos, deferred } : { todos };
}

/** The line a deferral writes into its todo's body. */
export function deferredLine(until: string, note: string | null, at: Date): string {
  const day = at.toISOString().slice(0, 16).replace("T", " ");
  return `**Readiness deferred** by the ops manager, ${day} UTC, until ${until} closes.${note ? ` ${note}` : ""}`;
}

/**
 * `defer_readiness` (AFK-1677): leave this todo out of the check until
 * `until`, one of its open needs, closes. Refuses where the product checks
 * no readiness, a todo that is not this product's unchecked open work, and
 * an `until` that is not one of its open needs — so a deferral reads no
 * todo its needs don't already name, and always ends.
 */
export async function deferReadinessCheck(
  productId: string,
  input: { todo: string; until: string; note?: string },
  now: Date = new Date(),
): Promise<{ ref: string; until: string }> {
  const product = await getProduct(productId);
  if (!product || !checksReadiness(product)) throw new Error(`${READINESS_NOT_CHECKED} Nothing was deferred.`);
  const row = await getTodo(input.todo);
  if (!row || row.productId !== productId) throw new Error(`no todo ${input.todo} on this product`);
  if (row.state !== "open") throw new Error(`${row.ref} is closed — only open work is checked`);
  if (row.hold !== null) throw new Error(`${row.ref} is an ${row.hold === "ask" ? "ask" : "trust todo"}, not work — it is never checked`);
  if (row.readinessCheckedAt !== null) throw new Error(`${row.ref} is already checked — nothing waits on its check to defer`);
  const needs = (await needsForTodos([row.id], [row])).get(row.id)?.needs ?? [];
  const until = await getTodo(input.until);
  const need = until ? needs.find((n) => n.id === until.id) : undefined;
  if (!need) {
    const open = needs.filter((n) => n.state === "open").map((n) => n.ref);
    throw new Error(
      `${input.until} is not one of ${row.ref}'s needs — defer only until a need closes${open.length ? ` (its open needs: ${open.join(", ")})` : "; it has no open needs"}`,
    );
  }
  if (need.state !== "open") throw new Error(`${need.ref} is already closed — check ${row.ref} now`);
  const note = input.note?.trim() || null;
  await deferReadiness(row.id, need.id, note);
  await appendTodoBody(BY_PLATFORM, row.id, deferredLine(need.ref, note, now));
  return { ref: row.ref, until: need.ref };
}

/** The line a check writes into its todo's body, so its Do and the next reader see what was found. */
export function checkedLine(holds: ListedTodo[], note: string | null, at: Date): string {
  const day = at.toISOString().slice(0, 16).replace("T", " ");
  const found =
    holds.length === 0
      ? "it needs nothing from outside a session"
      : `it needs ${holds.map((h) => `${h.ref} (${h.hold}: ${h.title})`).join(", ")}`;
  return `**Readiness checked** by the ops manager, ${day} UTC: ${found}.${note ? ` ${note}` : ""}`;
}

/**
 * `record_readiness`: stamp each todo checked, write what was found into its
 * body, and — where a deck is still being assembled — tell its live product
 * manager, so an ask filed after the information slide was written still
 * reaches it. Amendments need no word: the platform puts them on the deck
 * itself (AFK-526). Refuses a todo that is not this product's open work, and
 * refuses outright where the product checks no readiness, so no body gains a
 * line implying a gate that isn't there (AFK-921).
 */
export async function recordReadiness(
  productId: string,
  checks: { todo: string; note?: string }[],
  now: Date = new Date(),
): Promise<{ ref: string; holds: string[] }[]> {
  const product = await getProduct(productId);
  if (!product || !checksReadiness(product)) throw new Error(`${READINESS_NOT_CHECKED} Nothing was recorded.`);
  const todos = await Promise.all(checks.map(async ({ todo, note }) => {
    const row = await getTodo(todo);
    if (!row || row.productId !== productId) throw new Error(`no todo ${todo} on this product`);
    if (row.state !== "open") throw new Error(`${row.ref} is closed — only open work is checked`);
    if (row.hold !== null) throw new Error(`${row.ref} is an ${row.hold === "ask" ? "ask" : "trust todo"}, not work — it is never checked`);
    return { row, note: note?.trim() || null };
  }));
  await markReadinessChecked(todos.map((t) => t.row.id));
  const holdsOf = await openHoldsOf(todos.map((t) => t.row));
  const recorded = await Promise.all(todos.map(async ({ row, note }) => {
    const holds = holdsOf.get(row.id) ?? [];
    // Appended at the write, to the body as it is then (AFK-654): an edit
    // made since `row` was read is kept.
    await appendTodoBody(BY_PLATFORM, row.id, checkedLine(holds, note, now));
    return { ref: row.ref, holds: holds.map((h) => `${h.ref} (${h.hold})`) };
  }));
  await tellAssembler(productId, recorded);
  return recorded;
}

async function tellAssembler(productId: string, recorded: { ref: string; holds: string[] }[]): Promise<void> {
  const deck = await currentDeckForProduct(productId);
  if (!deck || deck.assembledAt || deck.assemblyFailedAt || deck.heldAt) return;
  await roleWakes.tell(
    { roleOf: { productId, job: "product_manager" } },
    async (live) =>
      live?.id === deck.assemblySessionId
        ? { message: readinessCheckedMessage(recorded), event: { type: "readiness_checked", payload: { todos: recorded.map((r) => r.ref) } } }
        : null,
    { ifAway: "drop" },
  );
}

/** What the wakes need of the world beyond the store — the suite scripts it. */
export interface ReadinessWorld {
  products: () => Promise<Product[]>;
  /**
   * Ask the ops manager, live or woken (`roleWakes.tell`): false where
   * it wasn't. `untell` runs wherever the ask never arrives, a run held for
   * its turn end included.
   */
  tell: (productId: string, refs: string[], untell: () => Promise<void>) => Promise<boolean>;
}

const managerWorld: ReadinessWorld = {
  products: async () => await listProducts("active"),
  tell: async (productId, refs, untell) =>
    toldHow(
      await roleWakes.tell(
        { roleOf: { productId, job: "ops_manager" } },
        async () => ({ message: readinessCheckWakeTask(await clickOpsFacts(productId)), event: { type: "readiness_asked", payload: { todos: refs } } }),
        // A wake waits while money is tight (AFK-1948): under either hold the
        // todo's own Do could not start. A live ops manager is told at once.
        { key: "readiness_asked", ifAway: "wake", wake: { label: READINESS_CHECK_WAKE_LABEL, attended: false, waitsForMoney: true }, untell },
      ),
    ) !== null,
};

/**
 * Send the ops manager every check that is due — never sent, or sent
 * `READINESS_RETRY_MS` ago and still unchecked — one message or wake per
 * product, and stamp what went. A wake refused stamps nothing, so the next
 * tick tries again. Returns the products asked.
 *
 * Claim first, then send (AFK-654): the stamps are written before the
 * message, conditional on each todo still being due as read, and only what
 * was claimed is sent — so two ticks, or a check landing meanwhile, never
 * send one ask twice. A send that fails or is refused puts the stamps back.
 */
export async function askForReadiness(now = Date.now(), world: ReadinessWorld = managerWorld): Promise<string[]> {
  const asked: string[] = [];
  for (const product of await world.products()) {
    if (!checksReadiness(product)) continue;
    const due = (await listReadinessPending(product.id)).filter(
      (t) => t.readinessWokenAt === null || now - Date.parse(t.readinessWokenAt) >= READINESS_RETRY_MS,
    );
    if (due.length === 0) continue;
    const at = new Date(now).toISOString();
    const reads = due.map((t) => ({ id: t.id, wokenAt: t.readinessWokenAt }));
    const claimed = new Set(await claimReadinessWake(reads, at));
    const sending = due.filter((t) => claimed.has(t.id));
    if (sending.length === 0) continue;
    const back = () => restoreReadinessWake(reads.filter((r) => claimed.has(r.id)), at);
    // A todo's first ask carries the person's or the Do's Ready forward, so
    // on the tier it still wakes the ops manager, whichever clock's tick asks
    // (the park, await and ask-check sweeps run the ready sweep's tick in
    // theirs); a retry is the clock's own, and quiet there (AFK-2459).
    const ask = () => world.tell(product.id, sending.map((t) => t.ref), back);
    let sent: boolean;
    try {
      sent = sending.some((t) => t.readinessWokenAt === null) ? await carryingActs(ask) : await ask();
    } catch (e) {
      await back();
      throw e;
    }
    if (!sent) {
      await back();
      continue;
    }
    asked.push(product.id);
  }
  return asked;
}

/** This product's todos waiting on their check, by ref — what read_deck names as still being checked. */
export async function readinessPendingRefs(productId: string): Promise<string[]> {
  const product = await getProduct(productId);
  if (!product || !checksReadiness(product)) return [];
  return (await listReadinessPending(productId)).map((t) => t.ref);
}
