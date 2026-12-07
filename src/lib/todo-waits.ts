import { homedir } from "node:os";
import { isScriptedProvider, type Account } from "./domain/clients";
import { type Product } from "./domain/products";
import { type Todo, type WaitReading } from "./domain/todos";
import { minimalLaunchReady } from "./shell-env";
import { mapModel } from "./account-token";
// Types only, so nothing here imports the store at runtime: the board is
// handed in by `todo-readers-wire.ts`, which imports both (AFK-5227).
import type { ClassifierCall, ClassifierCost, ModelUsageBlob } from "./domain/spend";
import { log } from "./log";
import { editTakesOver, queueBackfill, type Unread } from "./reading-backfill";

/**
 * What a todo's proof will wait for once it lands, read by a model from its
 * text (AFK-3166, D2 of AFK-3141's plan). AFK-3165's eval picked this over
 * fields on `add_todo`: filers given wait fields declared them on todos that
 * never waited, and stopped using the ones they had. So the platform reads
 * the text, on create and on each settled edit, as `todo-kind.ts` reads the
 * kind, and keeps the answer where no agent's read of a todo returns it.
 *
 * The schedule takes its "proves after" refs (`forecast.ts`), each holding
 * the todo's wake in `projection.ts` until that todo has landed, and
 * `read_todo` shows them. Nothing else is read since AFK-11672.
 *
 * The same kind of call as the kind's: one turn, no tools, no settings, on
 * the account the todo's client runs on, its cost on the spend ledger as the
 * platform's (`recordClassifierSpend`, classifier `todo-waits`), never the
 * todo's. A scripted account calls no model. Under the suite it reads
 * nothing; the prompt's parser is what the tests pin.
 */

/** Sonnet, as the kind: the first reading AFK-3165 scored ran on it. */
export const WAIT_READER_MODEL = "sonnet";

/** As the kind's: a todo rewritten three times in a minute is read once. */
const SETTLE_MS = 3_000;

/** A body longer than this is trimmed. A done-when usually sits past the opening, so more is kept than the kind's 3,000. */
const BODY_LIMIT = 6_000;

/**
 * The rules. D1's first prompt found the right wait on two thirds of the
 * todos that waited, and on four in five production waits, but declared one
 * on 43% of todos that never waited, since their text names a place or a
 * later step that took no time. So this one makes "none" the default and
 * names what is not a wait. Since AFK-11672 it asks only for "proves
 * after", the one reading the schedule takes: an anchor, a window and an
 * event each put the schedule further from what happened, so none is read.
 */
export const WAIT_RUBRIC = `You read one todo from a software team's list and say which other todos' changes must land before its proof can be read.

Most todos wait on no other todo. Their done-when is shown by tests, on the developer's own environment, on a copy of the change made before landing, or on an integration tier straight after landing, and the session closes. Answer none for those, however many other todos their text mentions.

Name a todo only where this todo's own text says its proof can't be read until that todo's change lands, though this todo's work can start now: PROVES AFTER — another todo, by its ref. A ref that is only context, a sibling in a plan, a seam, a todo this one needs before it can start, one it replaces, one that needs it, one it hands a later reading to, or one it was filed by, is not one.

Reply with one short line saying which todos its proof waits on, or "No wait.", then a final line reading exactly:

WAITS: {"proves_after": [refs]}`;

/** What the model is shown: the product and the todo. */
export function waitPromptFor(todo: Pick<Todo, "ref" | "title" | "body">, product: Pick<Product, "name"> | null): string {
  const body = todo.body.length > BODY_LIMIT ? `${todo.body.slice(0, BODY_LIMIT)}\n…(truncated)` : todo.body;
  return [
    product ? `Product: ${product.name}` : null,
    "",
    `Todo ${todo.ref}: ${todo.title}`,
    body ? `\n${body}` : "\n(no further detail)",
    "",
    "What does its proof wait for once it lands?",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** A ref as a todo names one: a prefix, a hyphen, a number. */
const REF = /^[A-Z][A-Z0-9]*-\d+$/;

/** No wait: what a reading with nothing in it says. */
export const NO_WAIT: WaitReading = { anchor: null, windowHours: null, event: null, provesAfter: [] };

/**
 * The reading out of what the model said: its last `WAITS:` line's
 * well-formed refs, less one to the todo itself. Anything else it names,
 * an anchor, a window or an event, is dropped (AFK-11672). Null where no
 * line parses, as for a failed call.
 */
export function readWaits(said: string, own: { ref: string }): WaitReading | null {
  const lines = said.split("\n").filter((l) => /^\s*\**\s*waits:/i.test(l));
  const line = lines[lines.length - 1];
  if (!line) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line.slice(line.toLowerCase().indexOf("waits:") + 6).replace(/^[\s*`]+|[\s*`]+$/g, ""));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const refs = Array.isArray(r.proves_after) ? r.proves_after.filter((x): x is string => typeof x === "string").map((x) => x.trim().toUpperCase()) : [];
  const provesAfter = [...new Set(refs.filter((x) => REF.test(x) && x !== own.ref.toUpperCase()))].slice(0, 5);
  return { anchor: null, windowHours: null, event: null, provesAfter };
}

type OnSpend = (cost: ClassifierCost) => void;

/** The one call, as the kind's (`one-turn.ts`): one turn, no tools, its text back. */
async function ask(prompt: string, model: string, onSpend: OnSpend | undefined, account: Account | null, place?: () => void): Promise<string | null> {
  const { oneTurn } = await import("./one-turn");
  // Spend is told before the answer is read, as the kind's is: a failed answer still cost.
  return await oneTurn({ call: "todo-waits", prompt, rubric: WAIT_RUBRIC, model, account, onSpend, for: "afk", ...(place ? { place } : {}) });
}

/** Read one todo's waits. Null where the call failed or said nothing parseable: the row stays unread, and its next edit reads it. */
export async function readTodoWaits(
  todo: Pick<Todo, "ref" | "title" | "body">,
  product: Pick<Product, "name"> | null,
  onSpend?: OnSpend,
  account: Account | null = null,
  model: string = WAIT_READER_MODEL,
  /** A place in afk's one-turn line the caller already holds (`oneTurnPlace`), which the call frees. */
  place?: () => void,
): Promise<WaitReading | null> {
  try {
    const said = await ask(waitPromptFor(todo, product), model, onSpend, account, place);
    return said === null ? null : readWaits(said, { ref: todo.ref });
  } catch (e) {
    if (process.env.KIND_DEBUG) log.error("todo-waits", `read waits of ${todo.ref} failed`, e);
    return null;
  }
}

/* ---- the queue, as the kind's ---- */

interface Board {
  getTodo: (id: string) => Promise<Todo | null>;
  getProduct: (id: string) => Promise<Product | null>;
  setWaitReading: (id: string, reading: WaitReading, model: string) => Promise<unknown>;
  recordClassifierSpend: (call: ClassifierCall) => Promise<unknown>;
  accountForProduct: (productId: string, model?: string) => Promise<Account | null>;
  /** Open todos not yet read, with their products, for the boot's backfill. */
  unread: () => Promise<Unread[]>;
}

interface Queue {
  settling: Map<string, ReturnType<typeof setTimeout>>;
  pending: Set<string>;
  waiting: string[];
  /**
   * Ids whose boot backfill reading waits for its place in the one-turn
   * line, behind every edit's (AFK-8989), until an edit takes it over
   * (AFK-12673); absent on a queue made before it.
   */
  backfill?: Set<string>;
}

const gq = globalThis as unknown as { __afkWaitQueue?: Queue; __afkWaitBoard?: Board };
const queue: Queue = (gq.__afkWaitQueue ??= { settling: new Map(), pending: new Set(), waiting: [] });
queue.backfill ??= new Set();
const backfillQueue = queue as Required<Queue>;

export function wireWaitReader(board: Board) {
  gq.__afkWaitBoard = board;
}

/** Read a todo's waits once its words have sat still a moment. */
export function readWaitsLater(todoId: string) {
  if (process.env.VITEST) return;
  clearTimeout(queue.settling.get(todoId));
  const timer = setTimeout(() => {
    queue.settling.delete(todoId);
    readEdited(todoId);
  }, SETTLE_MS);
  queue.settling.set(todoId, timer);
}

/** Read an edited todo whose words have settled: exported for its tests, which drive it with no timer (AFK-12673). */
export function readEdited(todoId: string) {
  // A todo the backfill holds in line is read now, as this edit's (AFK-12673).
  if (!editTakesOver(backfillQueue, todoId)) return;
  queue.pending.add(todoId);
  queue.waiting.push(todoId);
  pump();
}

/**
 * Read every open todo never read (AFK-3166): once at boot, so the install
 * that brings the reading reads the open list. Not on a tier: its seed's
 * hundreds of todos would be read on its default account, the real one, at
 * every fresh seed, about $8 on a rehearsal tier of 28 Oct 2026. A todo filed
 * or edited there is still read.
 */
export async function backfillWaitReadings(): Promise<number> {
  if (process.env.VITEST || process.env.AFK_TIER) return 0;
  return await backfillNow();
}

/** The backfill past its guards (`queueBackfill`, AFK-12673): exported for its tests. */
export async function backfillNow(): Promise<number> {
  const board = gq.__afkWaitBoard;
  if (!board) return 0;
  return await queueBackfill(backfillQueue, await board.unread(), {
    accountFor: async (productId) => await board.accountForProduct(productId, WAIT_READER_MODEL),
    place: async (account) => await (await import("./one-turn")).oneTurnPlace("todo-waits", account, { backfill: true }),
    read: async (todoId, account, place) => await readOnce(board, todoId, account, place),
  });
}

/** Start every queued edit's reading: each waits for its place in afk's one-turn line (AFK-8989), and reads the todo once it holds one. */
function pump() {
  while (queue.waiting.length > 0) {
    const todoId = queue.waiting.shift()!;
    void readQueued(todoId)
      .catch(() => undefined)
      .finally(() => queue.pending.delete(todoId));
  }
}

/** One queued edit's reading, as the pump starts it: exported for its tests, which drive it with no pump (AFK-8989). */
export async function readQueued(todoId: string) {
  const board = gq.__afkWaitBoard;
  if (!board) return;
  const queued = await board.getTodo(todoId);
  if (!queued || queued.state !== "open") return;
  const account = await board.accountForProduct(queued.productId, WAIT_READER_MODEL);
  if (!account) return;
  const { oneTurnPlace } = await import("./one-turn");
  const place = await oneTurnPlace("todo-waits", account);
  if (!place) return;
  try {
    await readOnce(board, todoId, account, place);
  } finally {
    place();
  }
}

/** Read a todo's waits once its call holds its place, as the todo then stands. */
async function readOnce(board: Board, todoId: string, account: Account, place: () => void) {
  const todo = await board.getTodo(todoId);
  if (!todo || todo.state !== "open") return;
  const product = await board.getProduct(todo.productId);
  const reading = await readTodoWaits(
    todo,
    product,
    // The product, and no todo: reading is what the platform costs to run (AFK-319).
    async (cost) =>
      await board.recordClassifierSpend({
        classifier: "todo-waits",
        model: cost.model,
        productId: todo.productId,
        accountId: account.id,
        cumUsd: cost.cumUsd,
        modelUsage: cost.modelUsage,
      }),
    account,
    WAIT_READER_MODEL,
    place,
  );
  if (reading) await board.setWaitReading(todoId, reading, WAIT_READER_MODEL);
}
