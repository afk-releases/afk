import type { EpicColour } from "./epic-colour";
import type { RowBand, RowCounts, RowKey, RowKind, RowState } from "./order";
import type { TodoHold, TodoKind, TodoSize } from "./domain/todos";
import { verifyWaitWords } from "./domain/chrome-status";
import { type ActivityWord } from "./domain/todos";
import type { Stretch } from "./projection";
import { textWidth } from "./title-cut";
import { aheadWords, possessive } from "./hold-words";
import type { QueueProduct } from "./domain/chrome-status";

/**
 * Plan's rows (AFK-3592; the Roadmap's before it, AFK-1185, P5 of epic
 * AFK-1179's plan): one product's rows as a person orders them, each with its
 * bar on a chart that faces forward from now. What the server reads is
 * `plan-read.ts`; this is the payload and the chart's geometry, pure, so
 * the page and the suite share one spelling.
 */

/** One open todo in a row, as its row unfolds to show it (AFK-1509): a row of the same table, with its own bar and state. */
export interface PlanTodo {
  ref: string;
  title: string;
  /** What afk reads it to be (AFK-3404), for its mark on Plan's unfolded row (AFK-3592); null unread, an ask or a trust todo. */
  kind: TodoKind | null;
  /** afk's estimate for the schedule (AFK-3406), drawn as its chip before the state (AFK-3592); null unread. */
  size: TodoSize | null;
  /** An ask's or a trust todo's own mark, never a kind's (AFK-1837). */
  hold?: TodoHold;
  /** A milestone's own todo, which wears the Flag. */
  milestone?: true;
  /** An ask carrying a click op (AFK-10219), which wears MousePointerClick. */
  clickOp?: true;
  /** Why it is where it is, by `TODO_STATE_RANK`'s precedence; `todoStateWords` says it. */
  state: PlanTodoState;
  /** Its own bar, from the schedule's `todos`; null in a held or iced row, which draws none. */
  bar: PlanTodoBar | null;
}

/**
 * Why an unfolded todo is where it is (AFK-1509, design c8ef8166 v3), in
 * precedence order: a Do working; something of yours (an ask in its epic, or
 * its Do's rest needs you); its Do resting on the clock, waiting on another
 * todo, or else Activity's word for its card; stopped by a person; queued;
 * awaiting its readiness check (AFK-1563); waiting on a day or a condition;
 * needing other todos. A held row's work
 * that simply waits its placement is `none`, and says nothing.
 */
export type PlanTodoState =
  | { kind: "working" }
  /** `since`: an ask's arrival in your Inbox ("Yours, in your Inbox since Sat"); absent for a Do's rest. */
  | { kind: "you"; since?: string; line?: string | null }
  | { kind: "resting"; until: string; line: string | null }
  /** `hidden` where the work is on a product the reader can't see: `ref` is then the words said in its place (AFK-1455). */
  | { kind: "waits_on"; ref: string; line: string | null; hidden?: true }
  | { kind: "activity"; word: ActivityWord; since: string | null; line: string | null }
  /** Its Do waits for its Verify (AFK-1747): "Waiting for its Verify · round 2". */
  | { kind: "verify"; round: number; line: string | null }
  /** Its Do sleeps while its change lands (AFK-2292): "Landing on afk". */
  | { kind: "landing"; repo: string; line: string | null }
  /** Its Do sleeps on proof of its landed change (AFK-2292): "Landed on afk, proving it", "Proving" on a tier's health, "Proving until 18:48" on a proving rest. */
  | { kind: "proving"; landed: string | null; until: string | null; line: string | null }
  | { kind: "stopped"; words: string }
  | { kind: "queued"; startsAt: string }
  /** Placed, but the sweep starts it only once the ops manager has checked it is ready (AFK-1421, AFK-1563). */
  | { kind: "checking" }
  /** `words`: "until 21 Oct", or the condition it waits on; `at` the day, for the order and its mark. */
  | { kind: "until"; words: string; at: string | null }
  /** The first needs it names; `more` counts the rest, products you can't see among them. */
  | { kind: "needs"; refs: string[]; more: number }
  /**
   * Its wait ends at a request to another team (AFK-14299), on Activity or
   * off it: `words` as Plan says it ("waits on Payments platform · raised 12
   * days ago"), amber where `stalled`; `more` counts its other open needs.
   */
  | { kind: "team"; words: string; stalled: boolean; more: number }
  | { kind: "iced" }
  | { kind: "none" };

/**
 * The order an unfolded row lists its todos in: working, yours, other Dos
 * under way, queued by start, then waits, dated first; then a person's
 * "not now", stopped beside iced (AFK-5674), after every state whose words
 * give a place, under the UX standard's *A list draws its rows in the order
 * their words give*.
 */
export const TODO_STATE_RANK: Record<PlanTodoState["kind"], number> = {
  working: 0,
  you: 1,
  resting: 2,
  waits_on: 2,
  activity: 2,
  verify: 2,
  landing: 2,
  proving: 2,
  queued: 3,
  checking: 4,
  until: 5,
  needs: 6,
  team: 6,
  stopped: 7,
  iced: 8,
  none: 9,
};

/** Sort an unfolded row's todos by `TODO_STATE_RANK`, queued by start and dated waits by day; otherwise as given. */
export function orderTodos<T extends { state: PlanTodoState }>(todos: readonly T[]): T[] {
  const key = (s: PlanTodoState): string =>
    s.kind === "queued" ? s.startsAt : s.kind === "until" ? (s.at ?? "~") : "";
  return todos
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const r = TODO_STATE_RANK[a.t.state.kind] - TODO_STATE_RANK[b.t.state.kind];
      if (r !== 0) return r;
      const ka = key(a.t.state);
      const kb = key(b.t.state);
      return ka < kb ? -1 : ka > kb ? 1 : a.i - b.i;
    })
    .map((x) => x.t);
}

/** An unfolded todo's bar, in hours from now, as `projection.todos[ref]` gives it, drawn as a row's is (`drawn`, AFK-3147). */
export interface PlanTodoBar {
  spans: Stretch[];
  /** Where it starts (0 for work under way) and ends. */
  startH: number | null;
  endH: number | null;
  /** Under way now: a stub into the left strip, solid while a Do runs, dashed where it rests. Its spans then start at now. */
  underWay: boolean;
  running: boolean;
  /** Its outlined mark: on its day (`until`), or under Later (null). Absent where it waits on nothing. */
  wait?: { until: string | null };
}

/** A done todo in a row's fold: newest first. */
export interface PlanDone {
  ref: string;
  title: string;
  closedAt: string;
}

/** A time as an unfolded row says it: "18:48" today, "Tue 08:40" within the week, "28 Oct 08:40" beyond. */
export function clockWords(iso: string, now: string): string {
  const d = new Date(iso);
  const n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === n.toDateString()) return hm;
  const days = (d.getTime() - n.getTime()) / 86_400_000;
  return Math.abs(days) < 6 ? `${WEEKDAYS[d.getDay()]} ${hm}` : `${dayMonth(iso)} ${hm}`;
}

/** What an unfolded todo's state says, first letter up: "Resting until Tue 08:40", "Queued, starts 18:48", "Needs" (its refs follow). */
export function todoStateWords(s: PlanTodoState, now: string): string {
  switch (s.kind) {
    case "working":
      return "Working";
    case "you":
      return s.since ? `Yours, in your Inbox since ${sinceDay(s.since, now)}` : "Needs you";
    case "resting":
      return `Resting until ${clockWords(s.until, now)}`;
    case "waits_on":
      return "Waits on";
    case "activity": {
      const word = s.word.charAt(0).toUpperCase() + s.word.slice(1);
      return s.since ? `${word} since ${clockWords(s.since, now)}` : word;
    }
    case "verify":
      return `Waiting for ${verifyWaitWords(s.round)}`;
    case "landing":
      return `Landing on ${s.repo}`;
    case "proving":
      return s.landed ? `Landed on ${s.landed}, proving it` : s.until ? `Proving until ${clockWords(s.until, now)}` : "Proving";
    case "stopped":
      return s.words.charAt(0).toUpperCase() + s.words.slice(1);
    case "queued":
      return `Queued, starts ${clockWords(s.startsAt, now)}`;
    case "checking":
      return "Being checked for readiness";
    case "until":
      return `Waits ${s.words}`;
    case "needs":
      return "Needs";
    case "team":
      return teamStateWords(s);
    case "iced":
      return "Iced";
    case "none":
      return "";
  }
}

/** A todo waiting on another team (AFK-14299): "Waits on Payments platform · raised 12 days ago, and 1 more". */
function teamStateWords(s: Extract<PlanTodoState, { kind: "team" }>): string {
  return `${s.words.charAt(0).toUpperCase()}${s.words.slice(1)}${s.more > 0 ? `, and ${s.more} more` : ""}`;
}

/**
 * A product's next start held for room in a cell placed by Kubernetes
 * (AFK-4037), as the sweep's queue status reads it: the todo it holds, the
 * cell and how many wait ahead. The schedule counts no cell's room queue,
 * so while it holds, a queued todo of the product reads it in place of a
 * start time (AFK-6585).
 */
export type RoomHold =
  | { next: string; cell: string; ahead: number; accounts?: undefined }
  /**
   * Room on its pool's accounts kept for the sessions running there
   * (AFK-12491): `accounts` is the pool's level, `line` the reason, R. Only
   * the next start reads it; a later one keeps its schedule's words, since
   * smaller work that fits starts ahead of it.
   */
  | { next: string; accounts: string; line: string; cell?: undefined };

/** The product's room hold from the chrome's queue status, or null where none holds its next start. */
export function roomHoldOf(products: readonly QueueProduct[] | undefined, productId: string): RoomHold | null {
  const p = products?.find((x) => x.productId === productId);
  if (!p?.next) return null;
  if (p.roomKept) return { next: p.next.ref, accounts: p.roomKept.level, line: p.roomKept.line };
  return p.roomHold ? { next: p.next.ref, cell: p.roomHold.cell, ahead: p.roomHold.ahead } : null;
}

/**
 * A room hold as a reader has it (AFK-4708): undefined until the chrome's
 * status first answers, since until then nobody knows whether room holds the
 * start, and a place that reads it says Loading… rather than the schedule's
 * time.
 */
export type RoomRead = RoomHold | null | undefined;

/** `roomHoldOf` off the chrome's status's queue, which is undefined until the status first answers (AFK-4708). */
export function roomHoldRead(queue: { products?: readonly QueueProduct[] } | undefined, productId: string): RoomRead {
  return queue ? roomHoldOf(queue.products, productId) : undefined;
}

/**
 * A queued todo's words while its product's next start waits for room
 * (AFK-6585): that start "Queued, waiting for room in Local cell, 2 ahead";
 * every later one "Queued, after room frees in Local cell", since only the
 * next start's place is counted. Room on its pool's accounts (AFK-12491)
 * reads "Queued, waiting for room on Acme's accounts" for the next start
 * alone, and null for a later one, which keeps its schedule's words.
 */
export function roomQueuedWords(ref: string, room: RoomHold): string | null {
  if (room.accounts !== undefined) return ref === room.next ? `Queued, waiting for room on ${possessive(room.accounts)} accounts` : null;
  return ref === room.next ? `Queued, ${aheadWords(room.cell, room.ahead)}` : `Queued, after room frees in ${room.cell}`;
}

/** An epic as a row wears it: its chip, its link, and where it lives. */
export interface PlanEpic {
  ref: string;
  title: string;
  label: string | null;
  colour: EpicColour;
  href: string;
  /** Its home product's name, where that isn't this product (decision 10). */
  homeName: string | null;
}

export interface PlanRow {
  key: RowKey;
  kind: RowKind;
  state: RowState;
  /** The words the row leads with. */
  title: string;
  epic: PlanEpic | null;
  /** The ref the sub-line leads with: the milestone's, the epic's, the journey's, or the hand-filed todo's. */
  ref: string | null;
  /** Its oldest open todo's filing: what a held row's age counts from. */
  since: string;
  /** Its open todos in `orderTodos`' order, an epic's asks among them. */
  todos: PlanTodo[];
  /** How many done todos on this product its fold at the foot lists, which fetches them as it opens (AFK-3814). */
  doneCount: number;
  /** Some todo of it has a Do working now. */
  working: boolean;
  /**
   * A placed row whose open work all waits on something outside it (AFK-1316,
   * AFK-3147): a date, a need, a condition or a proof's clock. It keeps its
   * place, wears *Waiting*, and says what it waits on. Null where any of it
   * needs you, which wins.
   */
  waitingOn: string[] | null;
  /** Its open todos that need you (AFK-3147), as the reader may see them: the row wears *Needs you*, and its sub-line names the first. */
  needsYou: string[];
  /**
   * The product manager moved it back — later in your order, or out of it —
   * and said why (AFK-1190). Shown until anyone moves the row again.
   */
  movedBack: { why: string; at: string } | null;
  bar: PlanBar;
  /** Its open todos by status, as the order counts them (AFK-3591's decided 3): what Plan's row says (AFK-3592). */
  status: RowCounts;
  /** Where a placed item with nothing running or ready falls (decided 5): Plan draws Proving at the foot, and Waiting at its place (AFK-4029). */
  band: RowBand | null;
  /** What a Waiting row leads its Todos with (AFK-4029); null on any other row. */
  lead: PlanLead | null;
}

/**
 * What a Waiting row says it waits on (AFK-4029, design a65a906f v2), ahead
 * of its figures. `needs` where its open todos need open todos outside it:
 * the one the schedule starts soonest, by ref (null where the reader sees
 * none of them), and `more` for the rest. Else `state`: the todo of it that
 * would start first, whose state words an unfolded row shows. A `needs`
 * lead's `team` is where that request stands, where the need is one
 * (AFK-14299), said in place of its ref.
 */
export type PlanLead = { kind: "needs"; ref: string | null; more: number; team?: { words: string; stalled: boolean } } | { kind: "state"; todo: PlanTodo };

/** A row's bar, in hours from now. */
export interface PlanBar {
  segments: Stretch[];
  /** Its work began before now: a stub runs into the strip at the left edge... */
  beganBefore: boolean;
  /** ...solid where some of it is running now, dashed where it stopped. */
  runningNow: boolean;
  /** Outlined marks: a todo waiting on a date (`until`), or on a need nothing has placed (null, under Later). */
  waits: { ref: string; until: string | null; checking?: true }[];
  /** A held row, faintly: where it would land if placed last now. */
  ifPlacedLast: { fromH: number; toH: number } | null;
}

export interface PlanUpkeep {
  share: number;
  /** Its open todos in `orderTodos`' order. */
  todos: PlanTodo[];
  /** How many of its todos were done in the last 7 days: its fold's, which fetches them as it opens (AFK-3814). */
  doneCount: number;
  /** Its stream on the chart, from now to where its order is projected to end; null with no pace or nothing ordered. */
  untilH: number | null;
  /** Its open todos by status, as the order counts them, `done` left at 0 (AFK-3592). */
  status: RowCounts;
}

/**
 * An open incident as Plan's Incidents band draws it (AFK-4027): ahead of
 * every item, oldest mark first, and in no item while it is marked.
 */
export interface PlanIncident {
  ref: string;
  title: string;
  /** Its filer's one line on what is live and broken now. */
  line: string;
  /** When it was marked: its place in the band. */
  markedAt: string;
  /** Its epic's pill, where it has one. */
  epic: PlanEpic | null;
  /**
   * Where it stands: its Do working, and since it went on Activity; else
   * why it waits, in the words of AFK-3995's stamp off Activity, or the
   * unfolded row's state words where nothing is stamped or its Do rests.
   */
  stands: { kind: "working"; since: string | null } | { kind: "waiting"; words: string };
  /** Its own bar, as an unfolded row's is. */
  bar: PlanTodoBar;
}

/**
 * The oldest kept reading a look at Plan is answered with without waiting
 * for a fresh one (`plan-kept.ts`): one older is shown only past a failed
 * refresh, and the page says its age (AFK-4090).
 */
export const PLAN_KEPT_MAX_MS = 15 * 60_000;

/**
 * Plan's GET at a product's own pace with nothing kept yet, as after a boot
 * (AFK-8781): the reading is still being worked out past the look's bound,
 * or its cold read failed and afk reads it again at `retryAt`. Sent as 200
 * only to a look that asks with `PLAN_SAYS_READING`; any other waits for the
 * reading, since a tab on the release before reads every 200 as the page.
 */
export type PlanWaiting = { reading: true } | { unread: true; retryAt: string };

/** The query a look adds where its page draws `PlanWaiting`. */
export const PLAN_SAYS_READING = "reading=say";

/** Whether an answer is `PlanWaiting`, not the page. */
export const isPlanWaiting = (x: object): x is PlanWaiting => ("reading" in x && x.reading === true) || ("unread" in x && x.unread === true);

/**
 * Plan (AFK-3592): one product's items in your order, upkeep beside them,
 * each with its bar, its todos by status and its band. What
 * `/api/products/[id]/plan` answers.
 */
export interface PlanPayload {
  product: { id: string; name: string; slug: string };
  now: string;
  /** The pace the bars are drawn at: the tried one, else the product's own (chosen, else last week's rate). 0 is no pace yet. */
  perDay: number;
  /** The cell its work runs in and how many Dos it runs at once (AFK-1445): the bars move when that does. */
  cell?: { name: string; slots: number | null } | null;
  upkeep: PlanUpkeep;
  /** Its open incidents, oldest mark first (AFK-4027): the band at the head, which only these make. */
  incidents: PlanIncident[];
  /** Placed rows in your order, then held newest first, iced, delivered. */
  rows: PlanRow[];
  /**
   * What holds the product's first new start past now (AFK-3144's
   * `poolHold`), for the line under the toolbar (AFK-3147): its pace, the
   * pool's meter guard, or a pool with nothing usable; until when (null
   * where nothing starts), and why, naming only the reader's own client.
   */
  hold: PlanHold | null;
  /**
   * When the reading was worked out, on the GET at the product's own pace
   * (AFK-4090): one older than `KEPT_MAX_MS` is kept past a failed refresh,
   * and the page says its age.
   */
  readAt?: string;
}

/**
 * Plan as a tab on the build before AFK-3814 reads it (rule 2.5): each row
 * and upkeep with its done todos, newest first, which that tab's fold draws
 * from the answer. `/api/products/[id]/plan` sends it to a client that asks
 * for no lean rows.
 */
export type WholePlanPayload = Omit<PlanPayload, "rows" | "upkeep"> & {
  rows: (PlanRow & { done: PlanDone[] })[];
  upkeep: PlanUpkeep & { done: PlanDone[] };
};

/** The answer as a client asking for lean rows reads it (`?rows=lean`, AFK-3814): each fold's count, none of its done todos. */
export function leanPlan(whole: WholePlanPayload): PlanPayload {
  const { done: _upkeepDone, ...upkeep } = whole.upkeep;
  return { ...whole, rows: whole.rows.map(({ done: _done, ...row }) => row), upkeep };
}

/**
 * A row as a client asking `rows=folded` reads it (AFK-4525): what it draws
 * folded, and no open todos, which `plan/todos` sends as the row unfolds.
 * `todosEndH` is the last dated end of its todos, which the chart's axis
 * reaches to (`lastDatedEnd`) whether the row is unfolded or not.
 */
export type FoldedRow = Omit<PlanRow, "todos"> & { todosEndH: number | null };

/** Upkeep folded (AFK-4525): no open todos, but the refs of its stopped ones, which Lift N stops lifts (AFK-5674). */
export type FoldedUpkeep = Omit<PlanUpkeep, "todos"> & { stopped: string[] };

/** Plan as the page and Up next read it (`?rows=folded`, AFK-4525): every row and upkeep folded, each fold's count, no done todos. */
export type FoldedPlanPayload = Omit<PlanPayload, "rows" | "upkeep"> & { rows: FoldedRow[]; upkeep: FoldedUpkeep };

/** Upkeep's stopped todos that Lift N stops lifts: an ask's stop is its own (AFK-5674). */
export function stoppedRefs(todos: readonly PlanTodo[]): string[] {
  return todos.filter((t) => t.state.kind === "stopped" && !t.hold).map((t) => t.ref);
}

/** The answer folded (`?rows=folded`, AFK-4525): what `leanPlan` gives, less every row's and upkeep's open todos. */
export function foldedPlan(whole: WholePlanPayload): FoldedPlanPayload {
  return foldPlan(leanPlan(whole));
}

/** Lean rows folded: each row's and upkeep's open todos taken out, and what the page still reads of them kept. */
export function foldPlan(lean: PlanPayload): FoldedPlanPayload {
  const { todos: upkeepTodos, ...upkeep } = lean.upkeep;
  return {
    ...lean,
    rows: lean.rows.map(({ todos, ...row }) => ({ ...row, todosEndH: todosEnd(todos, lean.now) })),
    upkeep: { ...upkeep, stopped: stoppedRefs(upkeepTodos) },
  };
}

/** The last dated end of a row's todos, in hours from now: their bars' spans and their dated waits. */
export function todosEnd(todos: readonly PlanTodo[], now: string): number | null {
  let end: number | null = null;
  const take = (h: number) => {
    if (Number.isFinite(h) && (end === null || h > end)) end = h;
  };
  for (const t of todos) {
    for (const s of t.bar?.spans ?? []) take(s.toH);
    const until = t.bar?.wait?.until;
    if (until) take((Date.parse(until) - Date.parse(now)) / 3_600_000);
  }
  return end;
}

export interface PlanHold {
  kind: "pace" | "meter" | "account";
  untilAt: string | null;
  clause: string;
}

/** The hold line (AFK-3147): "New starts wait until about 23:40: <why>.", its time to the nearest five minutes. */
export function holdWords(hold: PlanHold, now: string): string {
  const five = 5 * 60_000;
  const at = hold.untilAt ? new Date(Math.round(Date.parse(hold.untilAt) / five) * five).toISOString() : null;
  const until = at ? `New starts wait until about ${clockWords(at, now)}` : "Nothing new starts";
  return `${until}: ${hold.clause}.`;
}

/* ---- the chart's geometry: two speeds, from the cell's own width (AFK-6113, design 2bcd6571 v2) ---- */

/**
 * The chart's fixed parts, in px: the strip for work begun before today, a
 * day's width at its narrowest and widest, a week column's narrowest, and
 * Later's. The chart cell is never under `min`, its least below a 1168px
 * page (`PLAN_GRID`, AFK-6342); from one it is never under 355px.
 */
export const AXIS = { past: 14, dayMin: 28, dayMax: 53, weekMin: 44, later: 34, min: 260 } as const;

const WEEK_H = 7 * 24;

/**
 * The chart as one cell of a given width draws it: this week day by day,
 * more days where the width allows, then a column a week out to the week
 * holding the last dated end, then Later. Every x is px from the cell's left.
 */
export interface ChartAxis {
  width: number;
  /** Hours from now drawn day by day: to a Monday's midnight. */
  daysH: number;
  /** A day's width. */
  day: number;
  /** Week columns past the days, and each one's width. */
  weeks: number;
  week: number;
  /** Where Later begins. */
  later: number;
  /** Midnights: a day's faint line, a Monday's stronger, `break` where days give way to weeks. */
  ticks: { left: number; kind: "day" | "monday" | "break" }[];
  /** Now, each day and week with room, and Later. */
  labels: { left: number; text: string }[];
}

/** A header label's width in px: 11px Geist, upper case, tracked 0.025em, as the chart's head sets it. */
export function labelWidth(text: string): number {
  return textWidth(text.toUpperCase(), 11) + 0.275 * text.length;
}

/**
 * Lay the chart out in `width` px at `now`, out to `lastEndH`, the last dated
 * end of any row in hours from now (null where nothing is dated). Spare width
 * buys whole weeks drawn day by day, never wider days than `dayMax`; what is
 * left of it goes to the week columns. Where every dated end fits as days,
 * spare width still buys whole weeks of days, until days at their widest
 * would fill the chart, so it never ends in an empty stretch before Later.
 */
export function chartAxis(now: string, width: number, lastEndH: number | null): ChartAxis {
  const w = Math.max(width, AXIS.min);
  const start = new Date(now);
  /** Midnight `d` days on from today's, in hours from now. */
  const midnight = (d: number) => (new Date(start.getFullYear(), start.getMonth(), start.getDate() + d).getTime() - start.getTime()) / 3_600_000;
  let toMonday = 1;
  while (new Date(start.getFullYear(), start.getMonth(), start.getDate() + toMonday).getDay() !== 1) toMonday++;
  const thisWeekH = midnight(toMonday);
  const weeksNeeded = lastEndH === null || lastEndH <= thisWeekH ? 0 : Math.ceil((lastEndH - thisWeekH) / WEEK_H);
  const room = w - AXIS.past - AXIS.later;
  const base = (j: number) => (midnight(toMonday + 7 * j) / 24) * AXIS.dayMin + Math.max(weeksNeeded - j, 0) * AXIS.weekMin;
  let j = weeksNeeded;
  while (j > 0 && base(j) > room) j--;
  // Everything dated fits as days: spare width buys whole weeks more of days, until days at their widest would fill it.
  if (j === weeksNeeded) {
    const days = (k: number) => midnight(toMonday + 7 * k) / 24;
    while (days(j) * AXIS.dayMax < room && days(j + 1) * AXIS.dayMin <= room) j++;
  }
  const daysH = midnight(toMonday + 7 * j);
  const weeks = Math.max(weeksNeeded - j, 0);
  const day = Math.min(AXIS.dayMax, Math.max(AXIS.dayMin, (AXIS.dayMin * room) / base(j)));
  const daysEnd = AXIS.past + (daysH / 24) * day;
  const week = weeks > 0 ? Math.max((AXIS.past + room - daysEnd) / weeks, 0) : 0;
  const later = daysEnd + weeks * week;

  const ticks: ChartAxis["ticks"] = [];
  // Labels are taken by rank, Now and Later first, then each week's Monday,
  // then each Monday in the days, then the other days, and one shows only
  // where it clears those taken: by 4px, or 1px before Later's, which sits
  // tight against the last week's.
  const wanted: { left: number; text: string; rank: number }[] = [
    { left: AXIS.past + 3, text: "Now", rank: 0 },
    { left: later + 3, text: "Later", rank: 0 },
  ];
  for (let d = 1; d <= toMonday + 7 * j; d++) {
    const left = AXIS.past + (midnight(d) / 24) * day;
    const at = new Date(start.getFullYear(), start.getMonth(), start.getDate() + d);
    const monday = at.getDay() === 1;
    if (d === toMonday + 7 * j && weeks > 0) {
      ticks.push({ left, kind: "break" });
      break;
    }
    ticks.push({ left, kind: monday ? "monday" : "day" });
    wanted.push({ left: left + 3, text: monday ? `Mon ${at.getDate()}` : WEEKDAYS[at.getDay()], rank: monday ? 2 : 3 });
  }
  for (let k = 0; k < weeks; k++) {
    const left = daysEnd + k * week;
    if (k > 0) ticks.push({ left, kind: "monday" });
    wanted.push({ left: left + 3, text: dayMonth(new Date(start.getFullYear(), start.getMonth(), start.getDate() + toMonday + 7 * (j + k)).toISOString()), rank: 1 });
  }
  const labels: ChartAxis["labels"] = [];
  const clear = (l: { left: number; text: string }, o: { left: number; text: string }) => {
    const [a, b] = l.left < o.left ? [l, o] : [o, l];
    return a.left + labelWidth(a.text) + (b.text === "Later" ? 1 : 4) <= b.left;
  };
  for (const l of [...wanted].sort((x, y) => x.rank - y.rank)) {
    if (labels.every((o) => clear(l, o))) labels.push({ left: l.left, text: l.text });
  }
  labels.sort((x, y) => x.left - y.left);
  return { width: w, daysH, day, weeks, week, later, ticks, labels };
}

/** Hours from now as an x on the chart: on the days, then the weeks, held at Later's edge past them. */
export function xOfHours(axis: ChartAxis, h: number): number {
  const at = Math.max(h, 0);
  const daysEnd = AXIS.past + (axis.daysH / 24) * axis.day;
  if (at <= axis.daysH) return AXIS.past + (at / 24) * axis.day;
  return Math.min(daysEnd + ((at - axis.daysH) / WEEK_H) * axis.week, axis.later);
}

/** A span's left and width, never narrower than two pixels so a short todo still shows. */
export function spanOf(axis: ChartAxis, fromH: number, toH: number, min = 2): { left: number; width: number } {
  const left = xOfHours(axis, fromH);
  return { left, width: Math.max(xOfHours(axis, toH) - left, min) };
}

/**
 * Upkeep's stream, from now to where its order is projected to end: ended
 * there where the axis reaches it, and run on to the chart's right edge
 * where it outlasts every dated row, since it never ends.
 */
export function streamSpan(axis: ChartAxis, untilH: number): { left: number; width: number } {
  const span = spanOf(axis, 0, untilH, 4);
  return xOfHours(axis, untilH) < axis.later ? span : { left: span.left, width: axis.width - 4 - span.left };
}

/** Where an outlined mark goes: on its day, or under Later where it has none or it is past the weeks drawn. */
export function waitMark(axis: ChartAxis, until: string | null, now: string): { left: number; width: number } {
  const later = { left: axis.later + 4, width: AXIS.later - 10 };
  if (!until) return later;
  const h = (Date.parse(until) - Date.parse(now)) / 3_600_000;
  if (!Number.isFinite(h) || xOfHours(axis, h) >= axis.later) return later;
  return { left: xOfHours(axis, h), width: 8 };
}

/**
 * The last dated end on Plan, in hours from now: what the axis reaches to.
 * Placed rows' bars and dated waits, and incidents' bars; upkeep's stream,
 * which never ends, and a held row's would-be place reach no further.
 */
export function lastDatedEnd(data: Pick<FoldedPlanPayload, "rows" | "incidents" | "now">): number | null {
  let end: number | null = null;
  const take = (h: number | null) => {
    if (h !== null && Number.isFinite(h) && (end === null || h > end)) end = h;
  };
  const dated = (until: string | null) => until && take((Date.parse(until) - Date.parse(data.now)) / 3_600_000);
  for (const r of data.rows) {
    if (r.state !== "placed") continue;
    for (const s of r.bar.segments) take(s.toH);
    for (const w of r.bar.waits) dated(w.until);
    // Its todos' own, which a folded row carries as one figure (AFK-4525).
    take(r.todosEndH);
  }
  for (const i of data.incidents) {
    for (const s of i.bar.spans) take(s.toH);
    dated(i.bar.wait?.until ?? null);
  }
  return end;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A day as a sub-line says it: "8 Nov". */
export function dayMonth(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** The day something reached you, as an unfolded row says it: its weekday within the week, else its date. */
export function sinceDay(since: string, now: string): string {
  const days = (Date.parse(now) - Date.parse(since)) / 86_400_000;
  if (days < 1 && new Date(since).getDate() === new Date(now).getDate()) return "today";
  return days < 6 ? WEEKDAYS[new Date(since).getDay()] : dayMonth(since);
}

/**
 * A placed row's done-by (AFK-3592): the day its bar ends, "Wed 28 Oct",
 * however far off (AFK-6113), or "Later" where the schedule dates none of
 * it. Only a placed row has one.
 */
export function doneByWords(bar: Pick<PlanBar, "segments">, now: string): string {
  if (bar.segments.length === 0) return "Later";
  const endH = Math.max(...bar.segments.map((s) => s.toH));
  const at = new Date(Date.parse(now) + endH * 3_600_000);
  return `${WEEKDAYS[at.getDay()]} ${dayMonth(at.toISOString())}`;
}

/** How long a band's incident has worked, as its row says it (AFK-4027): "Working · 41 min", "Working · 2 h 5 min". */
export function workingWords(since: string | null, now: string): string {
  if (!since) return "Working";
  const min = Math.max(0, Math.floor((Date.parse(now) - Date.parse(since)) / 60_000));
  return `Working · ${min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`}`;
}

/** A pace, dollars a day: cents where it is under ten, so a quiet product never reads $0. */
export function paceDollars(usd: number): string {
  return usd < 10 ? `$${usd.toFixed(2)}` : dollars(usd);
}

/** Dollars, whole, but cents under a dollar, so a little spent never reads $0. */
export function dollars(usd: number): string {
  if (usd > 0 && usd < 0.995) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd).toLocaleString("en-GB")}`;
}
