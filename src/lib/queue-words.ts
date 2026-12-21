import type { Hold } from "./admission";
import { ACCOUNT_HOLD, SESSION_STILL_LIVE, VERIFY_READING } from "./answers-queued";
import type { Cell } from "./cells/types";
import type { QueueProduct } from "./domain/chrome-status";
import type { ListedTodo, TodoAwait } from "./domain/todos";
import { hiddenLine } from "./hidden-line";
import { aheadWords, fullWords, noRoomWords, pausedWords, possessive, roomKeptLine } from "./hold-words";
import { standingWait } from "./incident-wait";
import type { PoolWorld } from "./pool-read";
import type { QueuedStand } from "./queued-stand";
import { seesProduct, type Sight } from "./sight";
import { waitingOf } from "./standing";
import { nextStartTryAt, startBackingOff } from "./start-failure";

/**
 * How `read_queue` (AFK-14642) words each hold, through the cut the
 * Security lead ruled (AFK-14631): every line here is worded from
 * structured parts, never passed on from a line another reader worded.
 * `queue-read.ts` reads the parts and says which rules hold for a reader.
 */

/** Who reads, as the cut needs it. */
export interface QueueReader {
  /** afk's own session: nothing is cut. */
  platform: boolean;
  sight: Sight;
  /** The reader's client. */
  clientId: string | null;
}

/** A hold as `read_queue` says it: its kind, its words through the cut, and since when where known. */
export interface QueueHold {
  kind: string;
  line: string;
  since?: string | null;
}

/** What the words of a hold may say, from the cut's rules. */
export interface HoldCut {
  platform: boolean;
  /** Rule 2: the product's pool sits at the product or its client. */
  poolNamed: boolean;
  /** Rule 5: the cell serves the reader's client alone. */
  cellAlone: boolean;
  /** The product's pool, worded by rule 2 where an account holds it. */
  accountLine: string;
}

/** An account's stop, by rule 2: the account back first is named only where the pool is the product's or its client's. */
export function accountLine(pools: PoolWorld, productId: string, platform: boolean): string {
  const level = { kind: "product" as const, id: productId };
  const pool = pools.poolOf(level);
  const back = pools.backAt(level);
  const when = back ? `, back at ${back}` : "";
  if (!platform && pool.from.kind === "all") return `an account in the product's pool is stopped${when}`;
  const pick = pools.pickAt(level);
  const first = pick.passed.find((p) => p.until === back) ?? pick.passed[0];
  return `${first?.accountName ?? `an account in ${possessive(pools.nameOf(pool.from))} pool`} is stopped${when}`;
}

/** Each kind of hold said with nothing of its own words: what an incident's stamp and a cut hold fall back to. */
export const KIND_WORDS: Record<string, string> = {
  "kill-switch": "the kill switch is engaged",
  "revive-held": "a restored board holds the revive until the transcripts are carried",
  "spend-ceiling": "the spend ceiling on this product holds new work",
  slots: "every Do slot in the cell is in use",
  adoption: "afk has just restarted and is still reconnecting to the sessions that were running",
  account: "an account in the product's pool is stopped",
  holder: `it ${ACCOUNT_HOLD}`,
  paused: "the cell is paused",
  cell: "waiting for room in the cell",
  never: "no node of the cell can ever hold the Do",
  pace: "the product's pace holds new work",
  meter: "the meter guard holds new starts for the client",
  room: roomKeptLine("the pool"),
  "sweep-failed": "the ready sweep failed at the last tick",
  live: "a session is live on it, so the sweep starts no Do there",
  backoff: "the last start failed, and the sweep tries again after a backoff",
  untried: "the tick tried none of the product's work",
  stopped: "a person stopped it",
  iced: "it is iced, and starts once a person thaws it",
  scheduled: "it is scheduled for a later day",
  held: "it is a hold, which no Do picks up",
  awaiting: "it waits on a condition",
  needs: "it needs other work done first",
  readiness: "it waits for the readiness check",
};

type Worded<K extends Hold["kind"]> = (hold: Extract<Hold, { kind: K }>, cut: HoldCut) => string;

/** Slots in a cell, its ceiling given only where the cell serves the reader's client alone. */
const slotsLine: Worded<"slots"> = (hold, cut) => {
  if (!cut.cellAlone) return `every Do slot in ${hold.cell} is in use`;
  return hold.ceiling <= 0 ? noRoomWords(hold.cell) : fullWords(hold.cell, hold.ceiling);
};

/** Room in a cell, the count ahead given only where the cell serves the reader's client alone (rule 3). */
const cellLine: Worded<"cell"> = (hold, cut) => (cut.cellAlone && hold.ahead !== undefined ? aheadWords(hold.cell, hold.ahead) : `waiting for room in ${hold.cell}`);

/** Its own words only for afk's own sessions: a restored board's names sessions, a node pool's fit names the cell's pools. */
const ownToAfk = (hold: { kind: string; why: string }, cut: HoldCut) => (cut.platform ? hold.why : KIND_WORDS[hold.kind]);

/** Its own line only where the pool sits at the product or its client (rule 2). */
const poolsOwn = (hold: { kind: string; line: string }, cut: HoldCut) => (cut.poolNamed ? hold.line : KIND_WORDS[hold.kind]);

/** One admission hold's words, kind by kind: each names only what its rule lets through. */
const HOLD_LINES: { [K in Hold["kind"]]: Worded<K> } = {
  "kill-switch": () => KIND_WORDS["kill-switch"],
  adoption: () => KIND_WORDS.adoption,
  "spend-ceiling": () => KIND_WORDS["spend-ceiling"],
  "revive-held": ownToAfk,
  never: ownToAfk,
  slots: slotsLine,
  account: (_hold, cut) => cut.accountLine,
  holder: () => KIND_WORDS.holder,
  paused: (hold) => `${pausedWords(hold.cell)} (${hold.strength})`,
  cell: cellLine,
  // `paceHold`'s words carry only this product's own spend and pace.
  pace: (hold) => `the product's pace holds it: ${hold.line}`,
  meter: poolsOwn,
  room: poolsOwn,
};

/** One admission hold, worded through the cut. */
export function holdWords(hold: Hold, cut: HoldCut): string {
  return (HOLD_LINES[hold.kind] as Worded<Hold["kind"]>)(hold as never, cut);
}

/** The cell that serves a product, as capacity's decider (`cellsOfProducts`) gives it: its name, and its pause where it is paused. */
export type HeldCell = Pick<Cell, "id" | "name" | "kind" | "pause">;

/** The next start's holds, in admission's order, each from what its `QueueProduct` already carries. */
const NEXT_HOLDS: ((p: QueueProduct, cell: HeldCell | null) => Hold | null)[] = [
  (p) => (p.overCeiling ? { kind: "spend-ceiling", product: "" } : null),
  (_p, cell) => (cell?.pause ? { kind: "paused", cell: cell.name, strength: cell.pause.strength } : null),
  (p) => (p.paceHold ? { kind: "pace", line: p.paceHold } : null),
  (p) => (p.accountAtLimit ? { kind: "account", stop: "" } : null),
  (p) => (p.meterHold ? { kind: "meter", line: p.meterHold } : null),
  (p) => (p.roomKept ? { kind: "room", line: p.roomKept.line } : null),
  (p) => (p.roomHold ? { kind: "cell", cell: p.roomHold.cell, ahead: p.roomHold.ahead } : null),
];

/**
 * The first hold a product's next start meets, in admission's order, from
 * what its `QueueProduct` carries (the plan's QueueProduct gains no field):
 * the kill switch, its spend ceiling, its cell's pause, its pace, its
 * pool's stop, the meter guard, room on its accounts, room in its cell.
 */
export function nextHold(p: QueueProduct, cell: HeldCell | null, killSwitch: boolean): Hold | null {
  if (killSwitch) return { kind: "kill-switch" };
  for (const held of NEXT_HOLDS) {
    const hold = held(p, cell);
    if (hold) return hold;
  }
  return null;
}

/** Whether the reader may see a product's work. */
export function sees(reader: QueueReader, productId: string): boolean {
  return reader.platform || seesProduct(reader.sight, productId);
}

/** Refs a reader may see, and a count of those it can't (rule 4). */
export function refsSeen(todos: readonly Pick<ListedTodo, "ref" | "productId">[], reader: QueueReader): string {
  const seen = todos.filter((t) => sees(reader, t.productId)).map((t) => t.ref);
  const hidden = todos.length - seen.length;
  return [...seen, ...(hidden > 0 ? [hiddenLine(hidden)] : [])].join(", ");
}

type Awaited_<K extends TodoAwait["kind"]> = (awaits: Extract<TodoAwait, { kind: K }>, carrierSeen: (ref: string) => boolean) => string;

/** A delivery's carrier, named only where the reader can read it, as read_todo cuts it. */
const deliveryWords: Awaited_<"delivery"> = (awaits, carrierSeen) => {
  const by = awaits.by && carrierSeen(awaits.by) ? `, which ${awaits.by} delivers` : "";
  return `it waits for ${awaits.target} to carry a commit of ${awaits.repo}${by}`;
};

/** What a todo awaits, kind by kind: never `sayAwait`'s line, which can name a commit, a check or a delivery's carrier. */
const AWAIT_LINES: { [K in TodoAwait["kind"]]: Awaited_<K> } = {
  install: () => "it waits for the board to run a release of afk carrying a commit",
  colima_restart: () => "it waits for the VM to restart",
  check: () => "it waits for a fixed check (a credential or a secret) to pass",
  written: () => "it waits on a written condition a person lifts",
  delivery: deliveryWords,
  occurrence: (awaits) => `it waits for an occurrence afk records (${awaits.occurrence.on})`,
};

/** What a todo awaits, from the kind of its `TodoAwait` alone (the plan Verify's note on rule 4). */
export function awaitWords(awaits: TodoAwait, carrierSeen: (ref: string) => boolean): string {
  return (AWAIT_LINES[awaits.kind] as Awaited_<TodoAwait["kind"]>)(awaits as never, carrierSeen);
}

/** A failed start's backoff: this todo's own failure, and when the sweep tries it again. */
function backoffHold(todo: Pick<ListedTodo, "startFailedAt" | "startFailures" | "startFailedWhy">): QueueHold {
  const at = nextStartTryAt(todo);
  return { kind: "backoff", line: `${todo.startFailedWhy ?? "the last start failed"}; next try at ${new Date(at ?? 0).toISOString()}` };
}

/** What an outside todo's words read: the reader, a delivery carrier's sight, the order's unchecked todos and the clock. */
export interface OutsideContext {
  reader: QueueReader;
  carrierSeen: (ref: string) => boolean;
  unchecked: ReadonlySet<string>;
  now: number;
}

/** A todo that waits by its standing: its needs through the cut, its await by kind, and the rest in `standingWait`'s own words. */
function waitingHold(todo: ListedTodo, waiting: string, needs: readonly ListedTodo[], ctx: OutsideContext): QueueHold | null {
  if (waiting === "needs") return { kind: "needs", line: `it needs ${refsSeen(needs, ctx.reader)} done first` };
  if (waiting === "awaiting") return { kind: "awaiting", line: todo.awaits ? awaitWords(todo.awaits, ctx.carrierSeen) : KIND_WORDS.awaiting };
  // Stopped, iced, scheduled and held: `standingWait`'s words carry only this todo's own facts.
  return standingWait(todo, []);
}

/** Why one todo of the order is no candidate, or null where the sweep could start it. */
export function outsideWhy(todo: ListedTodo, needs: readonly ListedTodo[], ctx: OutsideContext): QueueHold | null {
  const waiting = waitingOf(todo, needs.length);
  if (waiting) return waitingHold(todo, waiting, needs, ctx);
  if (ctx.unchecked.has(todo.id)) return { kind: "readiness", line: KIND_WORDS.readiness };
  return startBackingOff(todo, ctx.now) ? backoffHold(todo) : null;
}

/** A parked Do's stand, worded through the cut. */
export function standWords(stand: QueuedStand, cut: HoldCut): QueueHold {
  if (stand.kind === "verify") return { kind: "verify", line: VERIFY_READING };
  if (stand.kind === "live") return { kind: "live", line: SESSION_STILL_LIVE };
  if (stand.kind === "backoff") return { kind: "backoff", line: `${stand.why ?? "the last revive failed"}; next try at ${new Date(stand.at).toISOString()}` };
  return stand.hold ? { kind: stand.hold.kind, line: holdWords(stand.hold, cut) } : { kind: "none", line: "resuming now" };
}
