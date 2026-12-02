import type { ListedTodo } from "./domain/todos";
import type { Cell, RoomJob } from "./cells/types";
import { ACCOUNT_HOLD } from "./answers-queued";
import { aheadWords, fullWords, noRoomWords, pausedWords, within } from "./hold-words";

/**
 * Whether a Do may start or revive now, and if not, what holds it (AFK-1111):
 * the one place the ready sweep's holds are decided. The sweep asks it of
 * every due rest and every candidate in its order, and a queued Do's card
 * asks it why that Do has not resumed, so the card names the hold the sweep
 * stops at. Pure: the caller reads the world into `AdmissionFacts`, the
 * sweep from its survey and the card from a light read of its own.
 *
 * A revive and a start differ only where the sweep always has. A cell
 * paused after running todos finish still revives what it runs (AFK-1188);
 * pace and the meter guard hold only new work (AFK-1187, AFK-1946), the
 * guard never one tier-1 todo of each client at a time (AFK-3084); and a rest its product's spend
 * ceiling refuses is demoted by the sweep rather than held, unless it is owed
 * answers (AFK-589), which is the sweep's to act on, not this.
 */

export type Hold =
  /** The kill switch is engaged (AFK-1062): nothing starts or revives. */
  | { kind: "kill-switch" }
  /** A restored board holds its revives until its transcripts are carried (AFK-3342): `why` says which. */
  | { kind: "revive-held"; why: string }
  /** The product's spend ceiling refuses new work (AFK-342). */
  | { kind: "spend-ceiling"; product: string }
  /** Every Do slot in the local cell is taken, or its ceiling is 0 (AFK-1188). */
  | { kind: "slots"; cell: string; ceiling: number }
  /** afk has restarted and is still adopting its runners (AFK-705). */
  | { kind: "adoption" }
  /** The client's Claude account is at its limit, or stopped on money (AFK-429, AFK-840): `stop` says which. */
  | { kind: "account"; stop: string }
  /** The client's subscription doesn't serve the work's owner (AFK-1053). */
  | { kind: "holder"; why: string }
  /** The cell is paused (AFK-1188). */
  | { kind: "paused"; cell: string; strength: "todos" | "turn" | "now" }
  /**
   * On a hub, the client's cell has no room for another Do (AFK-639); under
   * its Kubernetes placement (AFK-2627), its queue of Dos is full, `ahead`
   * of them waiting.
   */
  | { kind: "cell"; cell: string; ahead?: number }
  /** On a hub, no node of the client's cell can ever hold its Do (AFK-2509): the sweep fails it, as `neverHeld` says why. */
  | { kind: "never"; why: string }
  /** The product's pace holds new work (AFK-1187), as `paceHold` says it. */
  | { kind: "pace"; line: string }
  /** The client's subscriptions would run low before the next one is back (AFK-1946, AFK-8265), as `meterLine` says it. */
  | { kind: "meter"; line: string }
  /**
   * No account in the Do's pool has room for it once the sessions running
   * there are counted (AFK-12491): `line` is the room-kept reason, R.
   */
  | { kind: "room"; line: string };

/** Whether a Do is being revived on a todo it rested on, or started on new work. */
export type AdmissionPath = "revive" | "start";

/** What the holds are judged on, read by the caller. */
export interface AdmissionFacts {
  killSwitch: boolean;
  /** The product's name where its spend ceiling refuses new work, else null. */
  spendCeiling: (productId: string) => Promise<string | null>;
  /** The local cell's free slots (off a hub); null where room is a cell's memory. */
  room: { cell: string; ceiling: number; free: number } | null;
  /** The runners spared at a restart are not all adopted yet. */
  adoptionPending: boolean;
  /** Why the product's client's account holds its work, or null. */
  accountStop: (productId: string) => Promise<string | null>;
  /** Why this todo waits for an account its owner may use, or null. */
  holder: (todo: ListedTodo) => Promise<string | null>;
  /**
   * Why a todo pinned to an account waits for that account, or null
   * (AFK-7264): asked in place of its product's pool and the holder, since
   * a pinned Do never runs on the pool. Absent, a pinned todo is held as
   * its product's pool would hold it.
   */
  pinStop?: (todo: ListedTodo) => Promise<string | null>;
  /** The cell the product's Dos run in. */
  cell: (productId: string) => Promise<Pick<Cell, "name" | "pause"> | null>;
  /**
   * On a hub: whether the product's cell has room for a Do, for a queued
   * Verify (AFK-4749), or for a new Do whose todo is no incident (`new`,
   * AFK-4037). Absent off a hub. Asked for a todo's Do, it reads the room
   * handed that Do at its Verify's verdict as its own (AFK-6071).
   */
  roomForDo?: (productId: string, job?: RoomJob, todoId?: string) => Promise<boolean>;
  /** On a hub: how many wait ahead in the product's cell, where it places by Kubernetes (AFK-2627), or null; ahead of a new Do, every session there waiting for room (AFK-4037). Absent holds no count. */
  dosAhead?: (productId: string, job?: RoomJob) => Promise<number | null>;
  /** On a hub: why no node of the product's cell can ever hold its Do, or null. Absent off a hub. */
  neverHoldsDo?: (productId: string) => Promise<string | null>;
  /** Why a restored board holds this todo's Do's revive (AFK-3342), or null. Absent holds nothing. */
  reviveHeld?: (todo: ListedTodo) => Promise<string | null>;
  /** The products' paces, for new work. Absent holds nothing. */
  pace?: { hold(todo: ListedTodo): string | null };
  /** Why the meter guard holds the product's new work (AFK-1946), or null. Absent holds nothing. */
  meter?: (productId: string) => Promise<string | null>;
  /**
   * The room-kept reason where no account in the todo's pool fits its Do
   * once the sessions running there are counted (AFK-12491), or null. Asked
   * of a Do's start or revive after the meter guard and before the cell's
   * room; never of a Verify, an incident's Do or the tier-1 todo the guard
   * lets past. Absent holds nothing.
   */
  roomKept?: (todo: ListedTodo, path: AdmissionPath) => Promise<string | null>;
  /** Which tier-1 upkeep starts past the meter guard (AFK-3084, `tierOneGate`). Absent, the guard holds tier 1 as it holds the rest. */
  tierOne?: { past(todoId: string): boolean; started(todoId: string): void };
}

export interface Admission {
  /** The hold every todo meets before its own — the kill switch, the slots, adoption — or null. */
  full(): Hold | null;
  /**
   * The first hold this todo meets on this path, in the order the sweep has
   * always met them, or null. A queued Verify is admitted as a revive is,
   * with its room asked for as a Verify's (`job`, AFK-4749), and a Do its
   * change Verify's verdict woke asks as one (`verdict`, AFK-6072).
   */
  hold(todo: ListedTodo, path: AdmissionPath, job?: "do" | "verify" | "verdict"): Promise<Hold | null>;
  /** A Do started or revived on this todo: it takes a slot, and a start counts against tier 1's one at a time. */
  take(todo: ListedTodo, path: AdmissionPath): void;
}

export function admission(facts: AdmissionFacts): Admission {
  let free = facts.room ? Math.max(0, facts.room.free) : Number.POSITIVE_INFINITY;
  const full = (): Hold | null => {
    if (facts.killSwitch) return { kind: "kill-switch" };
    if (free <= 0 && facts.room) return { kind: "slots", cell: facts.room.cell, ceiling: facts.room.ceiling };
    if (facts.adoptionPending) return { kind: "adoption" };
    return null;
  };
  // A Do no node can ever hold is not waiting for room (AFK-2509): it is
  // met before the room it would wait on for good.
  const roomIn = async (todo: ListedTodo, cell: Pick<Cell, "name"> | null, job: RoomJob): Promise<Hold | null> => {
    const why = (await facts.neverHoldsDo?.(todo.productId)) ?? null;
    if (why) return { kind: "never", why };
    if (!facts.roomForDo || (await facts.roomForDo(todo.productId, job, todo.id))) return null;
    const ahead = (await facts.dosAhead?.(todo.productId, job)) ?? null;
    return { kind: "cell", cell: cell?.name ?? "its cell", ...(ahead !== null ? { ahead } : {}) };
  };
  // Room on its pool's accounts (AFK-12491), where the caller has said it is asked: never a Verify's or an incident's.
  const roomKept = async (todo: ListedTodo, path: AdmissionPath, asked: boolean): Promise<Hold | null> => {
    const line = asked && !todo.incidentAt ? ((await facts.roomKept?.(todo, path)) ?? null) : null;
    return line ? { kind: "room", line } : null;
  };
  // Room on its pool's accounts, then room in its cell: the last two holds on either path.
  const roomThenCell = async (todo: ListedTodo, room: { path: AdmissionPath; asked: boolean }, cell: Pick<Cell, "name"> | null, job: RoomJob): Promise<Hold | null> =>
    (await roomKept(todo, room.path, room.asked)) ?? (await roomIn(todo, cell, job));
  const account = async (todo: ListedTodo): Promise<Hold | null> => {
    if (todo.accountId && facts.pinStop) {
      const stop = await facts.pinStop(todo);
      return stop ? { kind: "account", stop } : null;
    }
    const stop = await facts.accountStop(todo.productId);
    if (stop) return { kind: "account", stop };
    const why = await facts.holder(todo);
    return why ? { kind: "holder", why } : null;
  };
  return {
    full,
    async hold(todo, path, job = "do") {
      if (facts.killSwitch) return { kind: "kill-switch" };
      // Ahead of the rest: only the carry or a person lifts it (AFK-3342).
      if (path === "revive") {
        const why = (await facts.reviveHeld?.(todo)) ?? null;
        if (why) return { kind: "revive-held", why };
      }
      const product = await facts.spendCeiling(todo.productId);
      if (product !== null) return { kind: "spend-ceiling", product };
      const all = full();
      if (all) return all;
      if (path === "revive") {
        const held = await account(todo);
        if (held) return held;
        // Paused after running todos finish, a cell still revives the todos
        // it runs; the stronger two hold them until Resume (AFK-1188).
        const cell = await facts.cell(todo.productId);
        const pause = cell?.pause?.strength;
        if (cell && (pause === "turn" || pause === "now")) return { kind: "paused", cell: cell.name, strength: pause };
        // A Do coming back waits for room on its pool's accounts (AFK-12491), then in its cell.
        // An incident's Do coming back waits behind no queue either (AFK-7391).
        return await roomThenCell(todo, { path, asked: job !== "verify" }, cell, job === "do" && todo.incidentAt !== null ? "incident" : job);
      }
      // New work: a paused cell starts none of it, at any strength.
      const cell = await facts.cell(todo.productId);
      if (cell?.pause) return { kind: "paused", cell: cell.name, strength: cell.pause.strength };
      const line = facts.pace?.hold(todo) ?? null;
      if (line) return { kind: "pace", line };
      const held = await account(todo);
      if (held) return held;
      // An account out of usage says so first; the meter guard holds what it would start, never an incident (AFK-1946)
      // and never one tier-1 todo of each client at a time (AFK-3084).
      const meter = todo.incidentAt === null ? ((await facts.meter?.(todo.productId)) ?? null) : null;
      if (meter && !facts.tierOne?.past(todo.id)) return { kind: "meter", line: meter };
      // Then room on its pool's accounts (AFK-12491), for all but an incident's Do and the tier-1 todo the guard let past.
      // A new Do waits while the work in its cell waits for room; an incident's doesn't (AFK-4037),
      // nor for the queue its cell holds (AFK-7391).
      return await roomThenCell(todo, { path, asked: !meter }, cell, job === "do" ? (todo.incidentAt === null ? "new" : "incident") : job);
    },
    take(todo, path) {
      free -= 1;
      if (path === "start") facts.tierOne?.started(todo.id);
    },
  };
}

/**
 * What holds a Do, as a queued card's reason says it after its dash:
 * "Answers saved · resumes when a slot is free — M5 is paused". Null reads
 * as nothing holding it.
 */
export function holdLine(hold: Hold | null): string {
  if (!hold) return "resuming now";
  switch (hold.kind) {
    case "kill-switch":
      return "the kill switch is engaged";
    case "revive-held":
      return hold.why;
    case "spend-ceiling":
      return `${hold.product}'s spend ceiling is holding new work`;
    case "slots":
      return hold.ceiling <= 0 ? within(noRoomWords(hold.cell)) : fullWords(hold.cell, hold.ceiling);
    case "adoption":
      return "afk has just restarted and is still reconnecting to its running sessions";
    case "account":
      return hold.stop;
    case "holder":
      return ACCOUNT_HOLD;
    case "paused":
      return pausedWords(hold.cell);
    case "cell":
      return hold.ahead !== undefined ? aheadWords(hold.cell, hold.ahead) : `${hold.cell} has no room for another Do yet`;
    case "never":
      return hold.why;
    case "pace":
      return `the pace of its product holds it: ${hold.line}`;
    case "meter":
    case "room":
      return hold.line;
  }
}
