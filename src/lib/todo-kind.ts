import { homedir } from "node:os";
import { type Product } from "./domain/products";
import { TODO_KINDS, TODO_KIND_LABEL, TODO_KIND_MEANING, toTodoSize, type Todo, type TodoKind, type TodoKindAnswer, type TodoSize } from "./domain/todos";
import { nudge } from "./live";
import { minimalLaunchReady } from "./shell-env";
import { mapModel } from "./account-token";
import { isScriptedProvider, type Account } from "./domain/clients";
import { log } from "./log";
import { editTakesOver, queueBackfill, type Unread } from "./reading-backfill";
// Types only, so nothing here imports the store at runtime: the board is
// handed in by `todo-readers-wire.ts`, which imports both (AFK-5227).
import type { ClassifierCall, ClassifierCost, ModelUsageBlob } from "./domain/spend";

/**
 * What a todo is, answered by a model reading it: its kind, its size, and
 * whether its work lands a change in a repo, in one call (AFK-3404). The
 * waits reader (`todo-waits.ts`) stays a call of its own, since its prompt
 * was tuned apart (AFK-3166).
 *
 * This is deliberately not a session. Session rows and `session_events` are
 * written by `LiveSession`, not by the SDK, so a bare `query()` with a string
 * prompt, one turn and no tools spawns a CLI, answers, exits, and writes to
 * neither table — nothing appears on the sessions list, nothing appears on
 * the board's session marks, and the todo it classified is not "being worked
 * on". That is the whole reason the mechanism is a function call and not a
 * mode: a classification is not work anyone should be able to open.
 *
 * What it does leave behind, since AFK-319, is one row of the *spend ledger*
 * — and that changes nothing above. A ledger row is not a session row: it
 * names no session, opens nothing, appears on no list, and counts as *other*
 * on the Spend screen, which is what the platform costs to run rather than
 * what any piece of work cost. It says a Sonnet call happened, on this
 * product, for this many cents. Nothing else here knows it was written: the
 * write is the caller's, through the board seam below.
 *
 * It authenticates the way every other spawn here does: through the CLI, on
 * the Claude account of the client the todo belongs to, whatever that
 * account's provider (AFK-428, AFK-839). `minimalLaunch` hands over the
 * account's variables and the settings naming its credential helper, and
 * the model is named in the provider's own terms (`mapModel`).
 *
 * It is the one spawn here that does not take a login shell's environment.
 * Sessions and runs do, because they execute code and would otherwise inherit
 * afk's own leaks (AFK-24). This is text in and text out: no tools, no
 * working directory that matters, one turn. `minimalEnv()` gives it the
 * launchd handles, a PATH to find the CLI on and its account's variables, and
 * that is the whole of what it needs — which also means no 3.2s shell probe
 * per classification, and none of the contention three hundred of them at
 * once would cause.
 *
 * This module imports nothing from the store — the board arrives through
 * `wireClassifier`, which `todo-readers-wire.ts` calls (AFK-5227). One
 * direction, no cycle.
 */

/**
 * Sonnet — and the honest reason is that the measurement could not separate
 * the tiers, so the argument decided it.
 *
 * Both classified the whole 320-row board and were scored against the corpus
 * analysis. Haiku came out at 62.5% and then 66.3% on two passes; Sonnet at
 * 65.8%. Two runs of one model on one prompt vary by up to 5.4 points, so
 * none of those gaps is readable — a tempting three-point "edge" is nothing
 * of the kind at this sample size, and the record on AFK-69 says so plainly
 * rather than dressing up the winner.
 *
 * What decided it: this platform already makes model-backed judgements
 * continuously — the CLI's own auto mode judges every tool call — so a Sonnet
 * call per body edit is not an unusual expense here, and where two options
 * cannot be told apart the better-reasoning one is the safer default. It
 * fires on every create and every edit, and the `classifying` chip covers the
 * extra second or two it costs over Haiku.
 *
 * If the tier is ever revisited, `scripts/classify-todos.mts --out` is how:
 * several passes each, and a difference under about five points is noise.
 */
export const CLASSIFIER_MODEL = "sonnet";

/**
 * How long a body may sit still before it is worth classifying. A session
 * that rewrites a todo three times in a minute is one thought being written
 * down, not three, and it should cost one spawn.
 */
const SETTLE_MS = 3_000;

/**
 * A body longer than this is trimmed: 6,000 characters, as the waits
 * reader's, since a todo's size sits mostly in its done-when, often past the
 * opening. AFK-3403 measured the prompt below with this limit.
 */
const BODY_LIMIT = 6_000;

/**
 * The rules: AFK-3403's prompt, word for word, measured one todo per call
 * over 278 of afk's own todos as filed (record daf05fda). Against a judge
 * reading what each todo turned out to be, its kind agreed on 88.4% of the
 * todos the old set could be scored on, its size explained 27.9% of Do time
 * (the record's batched reader 30.0%, inside the bootstrap range), and its
 * lands-code answer was right on 86.3%, against 73% for the old kind rule.
 *
 * The size is unguided: S, M, L or XL with no definitions, as measured. The
 * reader is given nothing beyond the todo, the product's name and its ask:
 * neither the Overview, the proof rules nor worked examples beat a plain
 * rerun (AFK-3379's plan, Decided 8).
 */
export const RUBRIC = `You read one item on a software team's todo list and answer three things about the work it asks for.

KIND: exactly one of five.
${TODO_KINDS.map((k) => `- ${k}: ${TODO_KIND_MEANING[k]}`).join("\n")}

SIZE: one of S, M, L or XL.

LANDS: whether doing the work lands a change in a repo. yes or no.

Reply with one short line giving your reason, then three final lines reading exactly:

KIND: <feature, defect, debt, proof or research>
SIZE: <S, M, L or XL>
LANDS: <yes or no>`;

/**
 * What a classification cost, told to whoever asked for it (AFK-319).
 *
 * **A channel rather than a write**, because this module's promise is that it
 * never touches the board: the bake-off scores two models over three hundred
 * rows without either of them changing anything, and `scripts/classify-todos.mts`
 * drives it against a database it may have opened read-only. A caller that
 * wants the call on the spend ledger passes one of these; the two scripts
 * pass nothing and so cannot write, which is AFK-319's declined scope made
 * structural rather than remembered.
 *
 * The model is in what is handed over because `ask` is the one place that
 * knows which one ran — the default lives here and the scripts override it,
 * and writing that answer down twice is how this file once announced "model
 * haiku" while it was asking Sonnet.
 */
type OnSpend = (cost: ClassifierCost) => void;

/** The one call (`one-turn.ts`): one turn, no tools, on whichever engine the account runs, a line and a verdict back. */
async function ask(
  prompt: string,
  model: string,
  rubric: string,
  onSpend: OnSpend | undefined,
  account: Account | null,
  place?: () => void,
): Promise<TodoKindAnswer | null> {
  // The one-turn call loads at the call, and the SDK with it, so a file that never makes one never loads it (AFK-2346).
  const { oneTurn } = await import("./one-turn");
  // Spend is told whatever came back: a refusal, a max-turns stop or a reply
  // that parses into nothing still cost money, and a ledger that only counts
  // the answers it liked is not the bill.
  const said = await oneTurn({ call: "todo-kind", prompt, rubric, model, account, onSpend, for: "afk", ...(place ? { place } : {}) });
  return said === null ? null : readAnswer(said, model);
}

/**
 * The whole answer out of what the model said: the kind, the size, whether
 * it lands a change, and the line it gave for them.
 *
 * The reason is everything before the `KIND:` line, flattened and capped.
 * It is kept because the prompt asks for it anyway, and because it is what
 * the todo page's kind pill says afk read the todo as.
 */
export function readAnswer(said: string, model = CLASSIFIER_MODEL): TodoKindAnswer | null {
  const kind = readKind(said);
  if (!kind) return null;
  const reason = said
    .split(/kind:/i)[0]
    // Markdown emphasis, wherever it lands — this is going into a popover and
    // a title attribute, neither of which renders it.
    .replace(/\*\*|__|\*|`/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[#\s-]+/, "")
    .trim()
    .slice(0, REASON_LIMIT);
  return { kind, size: readSize(said), landsCode: readLands(said), reason: reason || null, model: modelName(model) };
}

/** The size out of its declared line, or null where none parses. */
export function readSize(said: string): TodoSize | null {
  const lines = [...said.matchAll(/size:\s*\**\s*(xl|s|m|l)\b/gi)];
  return toTodoSize(lines[lines.length - 1]?.[1]?.toUpperCase());
}

/** Whether it lands a change, out of its declared line, or null where none parses. */
export function readLands(said: string): boolean | null {
  const lines = [...said.matchAll(/lands:\s*\**\s*(yes|no)\b/gi)];
  const word = lines[lines.length - 1]?.[1]?.toLowerCase();
  return word === "yes" ? true : word === "no" ? false : null;
}

/** A reason is one line. A chatty model does not get to fill a column. */
const REASON_LIMIT = 400;

/**
 * How a model is named to a reader — "sonnet" is a catalogue alias, "Sonnet"
 * is what the picker says. Aliases only; a full wire id is shown as it is,
 * because there is nothing sensible to shorten it to.
 */
export function modelName(model: string): string {
  return /^[a-z]+$/.test(model) ? model[0].toUpperCase() + model.slice(1) : model;
}

/**
 * The kind out of what the model actually said.
 *
 * The declared line wins — the reasoning above it names kinds it is ruling
 * *out*, so the first word in the reply is routinely the wrong one. Falling
 * back to the last kind mentioned anywhere rescues a reply that dropped the
 * prefix without rescuing one that never chose; a refusal, an apology or an
 * empty answer matches nothing and comes back null, which reads as `no kind`.
 */
export function readKind(said: string): TodoKind | null {
  const declared = /kind:\s*([a-z ]+)/i.exec(said)?.[1]?.trim().toLowerCase();
  const named = TODO_KINDS.find((k) => declared === k || declared === TODO_KIND_LABEL[k]);
  if (named) return named;
  const lower = said.toLowerCase();
  let last: TodoKind | null = null;
  let at = -1;
  for (const kind of TODO_KINDS) {
    const found = lower.lastIndexOf(kind);
    if (found > at) [at, last] = [found, kind];
  }
  return last;
}

/**
 * What the model is shown: the product it is a todo of, and the todo. Open
 * todos are shown as they stand; a closed one as it was filed (`filedText`),
 * since its body has gathered what happened.
 */
export function promptFor(todo: Pick<Todo, "title" | "body">, product: Pick<Product, "name" | "ask"> | null): string {
  const body = todo.body.length > BODY_LIMIT
    ? `${todo.body.slice(0, BODY_LIMIT)}\n…(truncated)`
    : todo.body;
  return [
    // The ask is the shortest thing that says what the product is, and so
    // whether its users are developers, which a kind often turns on.
    product ? `Product: ${product.name}` : null,
    product?.ask ? `What that product is for: ${product.ask.trim()}` : null,
    "",
    `Todo: ${todo.title}`,
    body ? `\n${body}` : "\n(no further detail — the title is the whole thought)",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/**
 * Classify one todo, with no queue and no debounce — what the backfill script
 * drives directly, and what `classifyLater` eventually calls. Never writes: the
 * caller decides what to do with the answer, which is what lets the bake-off
 * score two models over the same rows without either of them touching the
 * board.
 */
export async function classifyTodo(
  todo: Pick<Todo, "ref" | "title" | "body">,
  product: Pick<Product, "name" | "ask"> | null,
  model: string = CLASSIFIER_MODEL,
  /**
   * The rules, swappable so a candidate wording can be scored against the one
   * in use over the whole board before it replaces it. The *Writing for
   * agents* document records that no harness existed for settling the no-op
   * test "by running the document, not by debate"; for this one prompt, this
   * parameter and `scripts/classify-todos.mts --rubric` are that harness,
   * and `scripts/todo-kind-cases.mts` writes the same prompts out where no
   * `claude` login is to hand (AFK-14044).
   */
  rubric: string = RUBRIC,
  /**
   * Told what the call cost, if you want to know (AFK-319). Omitted by both
   * scripts, which is how they stay off the ledger.
   */
  onSpend?: OnSpend,
  /**
   * The Claude account to ask on (AFK-428): the one the todo's client runs
   * on. Left out only by the scripts, which run on the shell's own login.
   */
  account: Account | null = null,
  /** A place in afk's one-turn line the caller already holds (`oneTurnPlace`), which the call frees. */
  place?: () => void,
): Promise<TodoKindAnswer | null> {
  try {
    return await ask(promptFor(todo, product), model, rubric, onSpend, account, place);
  } catch (e) {
    // Silent by default — a board of grey chips is the visible symptom, and
    // one line per row would drown a backfill's log. `KIND_DEBUG=1` is how
    // you find out why, and it is how the contention that made every call in
    // a burst fail was found at all.
    if (process.env.KIND_DEBUG) log.error("todo-kind", `classify ${todo.ref} failed`, e);
    // A spawn that failed, a CLI that broke, a handshake that never came.
    // The row keeps no kind; its next edit, or the next boot's backfill, is
    // the retry — a queue that retried by itself would turn one broken
    // install into three hundred spawns.
    return null;
  }
}

/* ---------------------------------------------------------------------------
 * The queue
 *
 * Everything below is about *when*, not *what*. It lives on globalThis for
 * the same reason the model catalogue does — a dev server's HMR reloads this
 * module while work is in flight, and two queues would run two spawns for one
 * edit.
 * ------------------------------------------------------------------------- */

interface Queue {
  /** Todo ids waiting for their body to settle, with the timer holding them. */
  settling: Map<string, ReturnType<typeof setTimeout>>;
  /** Todo ids queued or in flight — what the board draws as `classifying`. */
  pending: Set<string>;
  /** Ids queued, oldest first, until the pump starts them. */
  waiting: string[];
  /**
   * Ids whose boot backfill reading waits for its place in the one-turn
   * line, behind every edit's (AFK-8989), until a live edit takes it over
   * (AFK-12673); absent on a queue made before it.
   */
  backfill?: Set<string>;
}

const gq = globalThis as unknown as { __harnessKindQueue?: Queue };
const queue: Queue = (gq.__harnessKindQueue ??= {
  settling: new Map(),
  pending: new Set(),
  waiting: [],
});
queue.backfill ??= new Set();
const backfillQueue = queue as Required<Queue>;

/**
 * Which todos are being classified right now, by id.
 *
 * In-memory, and deliberately so: this is the same shape as the session
 * manager's live map, and it has the same lifetime. A restart drops a
 * mid-flight row back to `no kind`, where the boot's backfill reads it again
 * — which is honest, because the process that was going to answer is gone.
 */
export function todosBeingClassified(): Set<string> {
  return new Set(queue.pending);
}

/**
 * The seam the store is given so this module can reach a todo without
 * importing the store. `todo-readers-wire.ts` calls `wireClassifier` once at
 * module load, and the server loads it first at boot; nothing else does.
 */
interface Board {
  getTodo: (id: string) => Promise<Todo | null>;
  getProduct: (id: string) => Promise<Product | null>;
  setTodoReading: (id: string, answer: TodoKindAnswer) => Promise<unknown>;
  /**
   * A closed todo's title and body as filed (AFK-3404): its filer's
   * `add_todo` call, else its body with the dated lines added since cut off.
   */
  filedText: (todo: Todo) => Promise<{ title: string; body: string }>;
  /** The todos the boot's backfill reads, with their products (`todosUnreadForKind`). */
  unread: () => Promise<Unread[]>;
  /**
   * Put what the call cost on the spend ledger (AFK-319). On this seam rather
   * than imported, for the reason the whole seam exists: the store must not
   * load this module, nor this module the store.
   */
  recordClassifierSpend: (call: ClassifierCall) => Promise<unknown>;
  /**
   * The Claude account a product's classifier calls run on (AFK-428): the
   * pick at the product (AFK-2754), null where its whole pool is held. On
   * the seam for the same reason.
   */
  accountForProduct: (productId: string, model?: string) => Promise<Account | null>;
}

const gb = globalThis as unknown as { __harnessKindBoard?: Board };

export function wireClassifier(board: Board) {
  gb.__harnessKindBoard = board;
}

/**
 * Ask for this todo to be classified once its body stops moving.
 *
 * Fire and forget: nothing awaits it, and no surface's response waits on a
 * CLI spawn. Calling it again for the same todo restarts the settle timer
 * rather than queueing a second call, so three rewrites in a minute cost one
 * classification of the *last* of them.
 *
 * Silently does nothing under Vitest. The suite runs in about five seconds
 * and every test that creates a todo goes through the store; without this the
 * suite would spawn a CLI per todo and the rule that keeps it fast would be
 * gone (see the *Working in an isolated checkout* document).
 */
export function classifyLater(todoId: string) {
  if (process.env.VITEST) return;
  clearTimeout(queue.settling.get(todoId));
  const timer = setTimeout(() => {
    queue.settling.delete(todoId);
    readEdited(todoId);
  }, SETTLE_MS);
  queue.settling.set(todoId, timer);
}

/** Read an edited todo whose body has settled: exported for its tests, which drive it with no timer (AFK-12673). */
export function readEdited(todoId: string) {
  // A todo the backfill holds in line is read now, as this edit's (AFK-12673).
  if (!editTakesOver(backfillQueue, todoId)) return;
  queue.pending.add(todoId);
  queue.waiting.push(todoId);
  // The set below is read by three endpoints and is in memory, so the
  // browser hears about it only if it is told (AFK-274, ADR 0032). The
  // write that triggered this classification nudged a moment ago, before
  // the row was in the set — so without this the shimmer would wait on the
  // fallback poll.
  nudge();
  pump();
}

/**
 * Read every todo in the backfill's scope that lacks an answer (AFK-3404),
 * its calls behind every live edit's in afk's one-turn line
 * (`one-turn-line.ts`, AFK-8989). Idempotent: a todo answered is out of
 * scope, so a second run finds nothing and calls nothing. Once at boot, as
 * `backfillWaitReadings` is. Not on a tier unless `AFK_TIER_KIND_BACKFILL=1`
 * asks, as a rehearsal tier proving it does: a tier's seed reads every fresh
 * seed's todos on its default account, the real one. Returns how many it
 * queued.
 */
export async function backfillKindReadings(): Promise<number> {
  if (process.env.VITEST || (process.env.AFK_TIER && process.env.AFK_TIER_KIND_BACKFILL !== "1")) return 0;
  return await backfillNow();
}

/** The backfill past its guards (`queueBackfill`, AFK-12673): exported for its tests. */
export async function backfillNow(): Promise<number> {
  const board = gb.__harnessKindBoard;
  if (!board) return 0;
  const queued = await queueBackfill(backfillQueue, await board.unread(), {
    accountFor: async (productId) => await board.accountForProduct(productId, CLASSIFIER_MODEL),
    place: async (account) => await (await import("./one-turn")).oneTurnPlace("todo-kind", account, { backfill: true }),
    read: async (todoId, account, place) => await readOnce(board, todoId, account, place),
    settled: nudge,
  });
  nudge();
  return queued;
}

/**
 * Start every queued edit's reading: each waits for its place in afk's
 * one-turn line, which sizes how many CLIs run at once from the container's
 * memory (AFK-8989), and reads the todo only once it holds one.
 */
function pump() {
  while (queue.waiting.length > 0) {
    const todoId = queue.waiting.shift()!;
    void readQueued(todoId).finally(() => {
      queue.pending.delete(todoId);
      // A classification that answered has written a kind and nudged
      // already; one that failed or was refused has not.
      nudge();
    });
  }
}

/** One queued edit's reading, as the pump starts it: exported for its tests, which drive it with no pump (AFK-8989). */
export async function readQueued(todoId: string) {
  const board = gb.__harnessKindBoard;
  if (!board) return;
  const queued = await board.getTodo(todoId);
  // Deleted while it sat in the queue, or an ask or a trust todo, which
  // wears its hold's mark and is never read.
  if (!queued || queued.hold) return;
  const account = await board.accountForProduct(queued.productId, CLASSIFIER_MODEL);
  // Every account in its pool is held: it is read on a later edit or boot, as a failed call would be.
  if (!account) return;
  const { oneTurnPlace } = await import("./one-turn");
  const place = await oneTurnPlace("todo-kind", account);
  if (!place) return;
  try {
    await readOnce(board, todoId, account, place);
  } finally {
    place();
  }
}

/** Read a todo whose call holds its place, as it stands once it does: an edit made while it waited is the one read. */
async function readOnce(board: Board, todoId: string, account: Account, place: () => void) {
  const todo = await board.getTodo(todoId);
  if (!todo || todo.hold) return;
  // A closed todo is read as filed: its body since has gathered what happened.
  const text = todo.state === "closed" ? { ref: todo.ref, ...(await board.filedText(todo)) } : todo;
  const answer = await classifyTodo(
    text,
    await board.getProduct(todo.productId),
    CLASSIFIER_MODEL,
    RUBRIC,
    // The product the todo is on, and no todo id: reading is what the
    // platform costs to run, not what this piece of work cost (AFK-319).
    async (cost) =>
      await board.recordClassifierSpend({
        classifier: "todo-kind",
        model: cost.model,
        productId: todo.productId,
        accountId: account.id,
        cumUsd: cost.cumUsd,
        modelUsage: cost.modelUsage,
      }),
    account,
    place,
  );
  if (answer) await board.setTodoReading(todoId, answer);
}

/** How a kind reads in words: "feature", "defect". */
export function kindLabel(kind: TodoKind): string {
  return TODO_KIND_LABEL[kind];
}

/**
 * A closed todo's body as filed, where its filer's call can't be found
 * (AFK-3404): the body cut at its first paragraph that opens with a date or
 * a bold lead, which is how afk's appended lines (sent back, declined,
 * handed back, readiness, after close, lifted) and a session's dated
 * amendments ("*28 Oct 2026, …:*") begin. What it leaves is the opening a
 * filer wrote, or the whole body where none matches.
 */
export function bodyAsFiled(body: string): string {
  const paras = body.split(/\n\s*\n/);
  const at = paras.findIndex((p, i) => i > 0 && DATED_LEAD.test(p.trimStart()));
  return (at < 0 ? paras : paras.slice(0, at)).join("\n\n").trimEnd();
}

const DATED_LEAD =
  /^(\*\*(Sent back|Declined|Handed back as work|Readiness (deferred|checked)|After close|Kind pinned)\b|Lifted by |\*{1,2}[^*\n]{0,40}\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b)/;
