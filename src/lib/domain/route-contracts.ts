/* ---------- route response contracts ---------- */

import type { RequestSignal, RequestView } from "./requests";
import type { PersonState } from "./person-state";
import type { EpicColour } from "../epic-colour";
import type { TodoReading, TodoRevive, TodoVerify } from "./activity";
import type { AmendedDocument } from "./amendments";
import type { EnvironmentDeclaration, LandingOnCard, SpendFigure } from "./chrome-status";
import type { Client, ClientWithProducts, TodoPrefix } from "./clients";
import type { DocMeta, DocTouch } from "./documents";
import type { Actor, RoleScope } from "./jobs";
import type { NotLandedCommits, Product } from "./products";
import type { CellSized, TodoSessionSummary } from "./sessions";
import type { ActivityCardState, AskOutput, ActivityColumn, ActivityWord, ClosedTodoCounts, DesignCard, Epic, EpicProgress, ExplorationYield, ListedPlacing, ListedTodo, ListedTodoOnWire, Todo, TodoEpic, TodoFiledBySession, TodoHold, TodoNeed, TodoNeeds, TodoPlacing, TodoWait, VerificationState } from "./todos";

/*
 * The detail views' wire shapes: declared once here, asserted by the route
 * that serves each and consumed by the view through useDetail — no
 * hand-copied response types in components.
 */

/**
 * The query this release's pages fetch a product's detail with (AFK-2962).
 * It once left out the auto-mode entries, which are retired (AFK-1010), and
 * stays so a page's fetches are still one URL.
 */
export const PRODUCT_DETAIL_LEAN = "autoMode=none";

/** Where every page of this release reads a product's detail: one URL, so their fetches are one. */
export const productDetailUrl = (productId: string) => `/api/products/${encodeURIComponent(productId)}?${PRODUCT_DETAIL_LEAN}`;

/** GET /api/products/[id] */
export interface ProductDetail {
  product: Product;
  /**
   * The prefix this product's next todo will be minted under, resolved up the
   * chain — its own override, else its client's, else TODO — with the number
   * it will carry. Resolved server-side because the client has no view of the
   * counters.
   */
  todoPrefix: TodoPrefix;
  client: Client | null;
  /**
   * Commits since the last codebase pass — the staleness meter, summed
   * across the product's repos, because a pass looks at the whole codebase
   * rather than one layer of it. null when nothing is measurable; counted
   * from each repo's root when no pass has ever run.
   */
  commitsSinceArchPass: number | null;
  /**
   * What is waiting to be pushed, keyed by repo name — present only for the
   * repos that hold their pushes, because that is the only place the number
   * answers a question. An auto-pushing repo is either up to date or has a
   * failure to report through the session that hit it, and a count on every
   * row would be a readout of nothing.
   *
   * The number is commits ahead of the remote-tracking ref, read locally with
   * no fetch: `origin/main` moves when this machine pushes, so it is exact
   * about this checkout's own unpushed work, which is what the button acts on.
   * null means the upstream did not resolve at all — no tracking branch, or no
   * commits yet — which the row shows rather than rounding to zero.
   */
  unpushed: Record<string, number | null>;
  /**
   * The commits on main on GitHub that afk didn't land in the last 30 days,
   * keyed by repo name (AFK-10413): present only for the repos that land
   * through pull requests, whose main afk follows, since only there does
   * anyone but afk write main. The repo chip's popover lists them.
   */
  notLanded?: Record<string, NotLandedCommits>;
  /**
   * What the product declares about its environments (AFK-637), or null
   * where no repo carries `.afk/environment.yaml`.
   */
  environment: EnvironmentDeclaration | null;
  /**
   * This product's weekly spend ceiling (AFK-342), read off the limits
   * register rather than a column of its own. `capUsd: null` means no
   * ceiling is set — the ready sweep never blocks on it. Set by this
   * control, the user's own.
   */
  spendCeiling: ProductSpendCeiling;
}

/**
 * The per-todo maps a list of a product's todos carries beside its rows
 * (AFK-724), keyed by ref and holding only the rows sent with them: the
 * Todos tab's open halves, and each page of its closed half. What only the
 * pane draws, a todo's files, its filer, what needs it and what Place
 * brings along, is the pane's (AFK-1769), read with the todo from
 * `GET /api/todos/[id]`; `todoDocs` and `todoFiledBy` are there only for a
 * todo the board holds whole, as its pane read it.
 */
export interface ProductTodoMaps {
  /**
   * Todo ref → the session doing it, for every todo one is live on.
   *
   * Live in the sense the session manager means it: a row this instance can
   * still stream. Sessions never reach `ended` on their own (TODO-56), so a
   * marker built from stored status alone would show every todo ever started
   * as forever in flight.
   */
  todoSessions: Record<string, TodoSessionSummary>;
  /**
   * Todo ref → its attached documents, for the todos that have any. The
   * artefacts a session left behind: listed on the todo, expanded where
   * they are, and absent entirely for a todo with none.
   */
  todoDocs?: Record<string, DocMeta[]>;
  /**
   * Todo ref → what it needs, for the todos with any (AFK-170): each a leaf
   * with its state, which is what the row's mark draws. The pane's needs
   * line, both ways, is the pane's (AFK-1769).
   */
  todoNeeds: Record<string, { needs: NeedLeaf[] }>;
  /**
   * Todo ref → its placing (AFK-1184), for the open unstarted todos: where
   * its row stands. Absent for a todo outside every order. What a press of
   * Place meets is the pane's (AFK-1769), read with the todo.
   */
  todoPlacing: Record<string, ListedPlacing>;
  /**
   * Todo ref → the session that filed it, named and linked, for the todos an
   * agent filed from a session this store still has a row for.
   *
   * Resolved here rather than on the board because only the server can turn a
   * session id into a name and a page — `hrefForSession` is the one thing
   * that knows how a session link is spelled (TODO-104), and it reaches any
   * altitude, so a todo filed by a client session or by a session on another
   * product links just as well as one filed next door.
   */
  todoFiledBy?: Record<string, TodoFiledBySession>;
  /** Todo ref → its Verify (AFK-1747), for the todos a Verify was asked of: absent for the rest. */
  todoVerify?: Record<string, TodoVerify>;
  /** Todo ref → the document its newest amendment edits (AFK-2064), for the trust todos carrying one. */
  todoAmends?: Record<string, AmendedDocument>;
  /** The refs whose amendment edits a Working agreement (AFK-11833): only a todo's pane fills it, so a list's maps never carry it. */
  todoAgreement?: string[];
  /** Todo ref → what its Start would revive (AFK-11146), for the todos on Activity whose newest Do can be resumed. */
  todoRevive?: Record<string, TodoRevive>;
  /**
   * The refs of the todos a classifier is answering for right now, so the row
   * can say `classifying` rather than `no kind` in the seconds between a todo
   * being filed and the model replying.
   *
   * In-memory on the server, exactly like `todoSessions` above and for the
   * same reason: a restart drops a mid-flight row back to `no kind`, which is
   * honest, because the process that was going to answer is gone. The picker
   * re-fires it.
   */
  todosClassifying: string[];
  /** Todo ref → the epic it is in, for the todos in one. */
  todoEpic: Record<string, TodoEpic>;
  /** The refs whose epic is homed on a product the reader holds no role on (AFK-1131), cut from `todoEpic`. */
  todoEpicHidden?: string[];
}

/**
 * GET /api/products/[id]/todos (AFK-724): the Todos tab's open, iced and
 * scheduled halves as list rows, which the board splits itself, with their
 * maps, and the closed half's count under the board's filter. Closed rows
 * page apart, from `?half=closed`.
 */
export interface ProductTodos extends ProductTodoMaps {
  /** Every open todo, newest filed first, as a list row: its null fields left off where `rows=lean` asked (`listedFromWire`). */
  todos: ListedTodoOnWire[];
  /** How many closed todos match the board's filter: the Closed chip. */
  closedCount: number;
  /**
   * Every epic the pane could draw a container for: those homed here, and
   * those homed elsewhere with a member here. Oldest first.
   */
  epics: EpicSummary[];
  /**
   * The ids of the open todos the search in `q=` keeps (AFK-833), matched on
   * the server since a list row carries no body. Absent where nothing is searched.
   */
  matching?: string[];
}

/**
 * GET /api/products/[id]/todos?half=closed (AFK-724): one page of the
 * closed half, newest-closed first, narrowed by the board's filter, with its
 * rows' maps and what the half counts.
 */
export interface ClosedTodosPage extends ProductTodoMaps {
  todos: ListedTodo[];
  /** The cursor for the next page, or null where this was the last. */
  next: string | null;
  counts: ClosedTodoCounts;
}

/**
 * GET /api/todos/[id] (AFK-724): one todo whole, for the pane that opens it,
 * with its reading, so a todo no loaded list holds opens too.
 */
export interface TodoPane extends TodoReading {
  todo: Todo;
  /** On an ask or a trust todo, its newest Inbox stay and the amendment it names (AFK-3452); absent on any other todo. */
  holdInbox?: HoldInbox;
  /** What a command printed on each of an ask's steps (AFK-10868), redacted as this read; absent where no tick marks one. */
  outputs?: AskOutput[];
  /** What the command printed, where the user sent the ask back with it (AFK-10869), redacted as this read; absent unless it is sent back with one. */
  sentBackOutput?: string;
  /** On a request, its own part of the page (AFK-14295); absent on every other todo. */
  request?: RequestView;
  /** On an open Ask or request, where its person stands on it, once one is set (AFK-14300); absent otherwise. */
  person?: PersonState;
}

/**
 * A hold's place in the Inbox (AFK-3452): its newest stay, over every key it
 * has had, and on a trust todo the amendment that stay names, or its newest
 * where none has shown in the Inbox yet. Its page goes back to the stay, and
 * draws that amendment.
 */
export interface HoldInbox {
  stay: {
    id: string;
    /** Its Inbox key: `ask:<todo id>` or `amendment:<id>`. */
    key: string;
    arrivedAt: string;
    /** Still waiting in the Inbox. */
    open: boolean;
    /** How it settled, in History's words, once it has left. */
    settled: string | null;
  } | null;
  amendment: { id: string; pending: boolean } | null;
}

/**
 * An epic as the Todos tab's container draws it (AFK-724): itself without
 * its words, its home named, and its counts by aggregate. Its pane reads
 * the whole epic from `/api/epics/[id]`.
 */
export interface EpicSummary extends Omit<Epic, "body" | "acceptance"> {
  productName: string;
  progress: EpicProgress;
}

/** The Overview card's whole read of AFK-342's ceiling. */
export interface ProductSpendCeiling {
  capUsd: number | null;
  /** Rolling seven days to now, refreshed on the ready sweep's own cadence — a few seconds stale at most. */
  currentReadingUsd: number | null;
  /** How many sweep ticks this ceiling has actually held work back, ever (AFK-342's "measured against a before"). */
  firedCount: number;
}

/**
 * GET /api/activity — everything the page can need, in one poll.
 *
 * Attachments and filed-by ride along as the Todos tab's maps do: the pane
 * draws them beside the todo's words, which it reads from `/api/todos/[id]`
 * (AFK-724). The per-todo maps behind both are one helper, so the two
 * surfaces cannot drift.
 */
export interface ActivityBoard {
  /**
   * Cards that read as having something on them — the header's count, and
   * `liveCardState`'s reading rather than a count of `session` fields, so the
   * number and the grounds down the columns cannot disagree (AFK-266) —
   * less a card whose session is only answering another todo's questions,
   * which the Ready pill does not count either (AFK-673, `runningCount`).
   */
  running: number;
  cards: ActivityCard[];
  /** Only products with a card on the board, for the filter, each with its client. */
  products: { id: string; name: string; clientId: string; count: number }[];
  /** Up next (AFK-3593): the head of the order, Activity's first column. Absent from a server before it. */
  upNext?: UpNext;
  /**
   * Each column's whole count at the asked scope, and how many of them read
   * `queued`, where the request asked for capped columns (AFK-11914): the
   * cards then hold at most `ACTIVITY_COLUMN_CAP` a column, more where the
   * page widened one or a `?todo=` card sits past it.
   */
  columns?: Record<ActivityColumn, ActivityColumnCount>;
}

/** A column's whole count, and how many of its cards read `queued` (AFK-4932), as its header says them. */
export interface ActivityColumnCount {
  count: number;
  queued: number;
}

/**
 * A list todo's fields an Activity card never sends (AFK-8801): nothing the
 * page draws or decides from reads them, which `ActivityTodo` holds the
 * compiler to, and the real board's cards spent some 270 bytes each on them.
 */
export const UNSENT_ON_ACTIVITY = ["waitReading", "waitReadAt", "kindModel", "kindAt", "rankedAt", "readinessCheckedAt", "readinessAskedAt", "readinessWokenAt", "creatorSessionId", "upkeepPosition"] as const;

/** A card's todo: a list row without the fields Activity never sends. */
export type ActivityTodo = Omit<ListedTodo, (typeof UNSENT_ON_ACTIVITY)[number]>;

/**
 * The `cards=` value this release's Activity asks with (AFK-8801), for
 * `ActivityBoardOnWire`'s cards. A bare GET, as a tab on the release before
 * asks, answers every card whole, its todo with every list field.
 */
export const ACTIVITY_LEAN_CARDS = "lean";

/**
 * The `columns=` value this release's Activity asks with (AFK-11914): each
 * column sends at most `ACTIVITY_COLUMN_CAP` cards, with `columns` saying
 * every column's whole count. A request without it, as a tab on the release
 * before asks, answers every card.
 */
export const ACTIVITY_CAPPED_COLUMNS = "capped";

/**
 * The most cards a column sends until the page widens it (AFK-11914). It
 * holds one look at Activity under 1 MiB whatever the board's size: a lean
 * card weighed about 2,260 bytes on the real board at its peak (AFK-8801), so
 * seven columns of 40 are about 633,000 bytes, leaving some 400,000 for Up
 * next, the filter's products and the cards' growth, where seven of 66 would
 * fill the MiB alone. The route budgets project the route at seven of it.
 */
export const ACTIVITY_COLUMN_CAP = 40;

export const ACTIVITY_URL = `/api/activity?cards=${ACTIVITY_LEAN_CARDS}&columns=${ACTIVITY_CAPPED_COLUMNS}`;

/**
 * What a capped look asks beside `ACTIVITY_URL` (AFK-11914): the page's
 * scope's products (null at All), each widened column's limit, and the card
 * `?todo=` names, which is sent wherever it sits in its column.
 */
export interface ActivityAsk {
  products: string[] | null;
  limits: Partial<Record<ActivityColumn, number>>;
  todo: string | null;
}

/** `ACTIVITY_URL` with what the page asks beside it, in one order, so one ask is always one URL. */
export function activityUrl(ask: ActivityAsk): string {
  const params = new URLSearchParams();
  if (ask.products) params.set("products", [...ask.products].sort().join(","));
  const limits = Object.entries(ask.limits).filter(([, n]) => n !== undefined && n > ACTIVITY_COLUMN_CAP);
  if (limits.length) params.set("limits", limits.sort(([a], [b]) => a.localeCompare(b)).map(([c, n]) => `${c}:${n}`).join(","));
  if (ask.todo) params.set("todo", ask.todo);
  const rest = params.toString();
  return rest ? `${ACTIVITY_URL}&${rest}` : ACTIVITY_URL;
}

/**
 * Activity as `/api/activity?cards=lean` sends it (AFK-8801), `cardOnWire` in
 * `activity-wire.ts`: each card's todo with its null fields left off, as the
 * Todos tab's lean rows (AFK-2160), and each of the card's own fields left
 * off where it holds what an idle card does. `cardFromWire` puts them back.
 */
export type ActivityBoardOnWire = Omit<ActivityBoard, "cards"> & { cards: ActivityCardOnWire[] };
export type ActivityCardOnWire = Omit<ActivityTodoCard, "todo" | ActivityCardDefault> &
  Partial<Pick<ActivityTodoCard, ActivityCardDefault>> & { todo: Omit<ListedTodoOnWire, (typeof UNSENT_ON_ACTIVITY)[number]> };
/** The card's fields left off where they hold an idle card's value. */
export type ActivityCardDefault = "session" | "attachments" | "filedBy" | "epic" | "needs" | "placing" | "classifying" | "verify" | "quietSince" | "unpushed" | "queued" | "chain" | "retryComing";

/**
 * When the cells' schedule a look shows was worked out, and from when it
 * counts as old (AFK-5094): past `oldAt` by the page's own clock, the page
 * says its age, as Plan's age line does, until a fresh reading lands.
 */
export interface ScheduleAge {
  readAt: string;
  oldAt: string;
}

/**
 * Up next (AFK-3593): what the sweep starts next, across every product in
 * its one list, each product's head cut at the most any scope shows, and
 * each product's cell, which sizes the column at a scope (`upNextAt`).
 */
export interface UpNext {
  /** The kept schedule's age, where the cards came from one (AFK-5094). */
  age?: ScheduleAge;
  cards: UpNextCard[];
  /** Set where the cells' schedule is still being worked out after a boot (AFK-5094): the column says so rather than that nothing can start. */
  reading?: true;
  /** Set where the cells' schedule couldn't be read and no good reading answers (AFK-8807): the column says so, and when afk reads it again. */
  unread?: true;
  /** With `unread`: when a look starts the reading again, as an ISO time. */
  retryAt?: string;
  /** Each product's cell, by product id: its name, its slots, how many live Dos hold, and what holds its next start. */
  cells: Record<
    string,
    { name: string; slots: number; inUse: number; hold: { untilAt: string | null; clause: string } | null }
  >;
}

/** A todo in Up next: never started, so no column, state or session. */
export interface UpNextCard {
  /** Its incident line where it is marked one (AFK-4028), for the badge. */
  todo: Pick<ListedTodo, "id" | "ref" | "title" | "kind" | "productId" | "incident">;
  product: { id: string; name: string };
  /** The item it starts with in the Plan. */
  item: UpNextItem;
  /** When its schedule starts it; null where the pace never reaches it. */
  startsAt: string | null;
  /** Where it is pinned to an account that can't start its Do yet (AFK-7264), that account's stop, as its line says it. */
  pinHeld?: string;
}

/** An item of the Plan as an Up next card wears it (AFK-3591): its kind, its ref and title, and an epic's pill. */
export interface UpNextItem {
  key: string;
  kind: "milestone" | "epic" | "journey" | "todo" | "upkeep";
  ref: string | null;
  title: string;
  /** An epic's pill, and its home product, which may be another one's (AFK-1131). */
  epic: { ref: string; label: string | null; colour: EpicColour; title: string; productId: string } | null;
}

/**
 * A need as a list's row names it (AFK-1769): its ref and whether it is met,
 * or `hidden` on a product the reader can't see. Its title and the rest are
 * the pane's.
 */
export type NeedLeaf = Pick<TodoNeed, "ref" | "state" | "outcome" | "productId" | "hidden">;

/** One card on Activity: a todo in flight. */
export type ActivityCard = ActivityTodoCard;

/**
 * Where a parked card's chain of waits ends (AFK-1923), read for a whole
 * board by `waitChainsFor`. A chain runs on from the card's own wait through
 * each todo it reaches: a parked Do's wait, an unstarted todo's open needs,
 * and a held target's open fixes (AFK-2246).
 */
export interface WaitChain {
  /**
   * The person's act it ends at, the first by the order its waits were
   * written, or null where every chain from it ends at work. `act` is a hold,
   * or the wait kind of a Do parked on a person's act (`personsAct` in
   * `WAIT_KINDS`); `direct` where it is the very todo the card's `todo` wait
   * names; `hidden`, with no ref, where it is on a product the reader can't
   * see (`chainFor`).
   */
  behind: {
    act: TodoHold | TodoWait["kind"] | "click_op";
    ref: string;
    productId: string;
    direct: boolean;
    hidden?: true;
    /**
     * Whom a stored question or a sitting it ends at waits on (AFK-13961):
     * its oldest stored question's named person, else its owner, or null;
     * absent at any other end.
     */
    whom?: Actor | null;
    /** The request it ends at, by its todo's id (AFK-14299): absent at any other end. */
    requestId?: string;
    /**
     * Where that request stands (AFK-14299), where the surface reads it
     * (`withRequests`): Activity's card says it. Absent at any other end,
     * and where the request is on a product the reader can't see.
     */
    request?: RequestSignal;
    /** The Ask it ends at, by its todo's id (AFK-14300): absent at any other end. */
    askId?: string;
    /** Where that Ask's person stands on it (AFK-14300), where one is set and the surface reads it (`withRequests`). */
    person?: PersonState;
  } | null;
  /** A delivery wait on a target a failed release Verify holds: that target's open fixes, in ref order. */
  fixes: { ref: string; productId: string }[];
  /**
   * Where no person's act stands in the way, the first linked todo it
   * reaches (AFK-2656): work waiting on another team's issue, its key, and
   * where that is, as `Payments API's Jira`. Absent where it reaches none,
   * or one on a product the reader can't see.
   */
  upstream?: { ref: string; productId: string; key: string; where: string };
}

/** A todo's card: the todo, where it sits, what it says about itself, and its reading. */
export interface ActivityTodoCard extends TodoReading {
  kind: "todo";
  todo: ActivityTodo;
  product: { id: string; name: string };
  column: ActivityColumn;
  state: ActivityCardState;
  /** When it entered this column — the sort key inside it, longest first. */
  enteredAt: string;
  /** Parked only: when anything last happened on this todo. */
  quietSince: string | null;
  /**
   * Done only: this todo's own commits not yet pushed, and which repos hold
   * them. null means the product's reference index is still scanning, so the
   * question cannot be answered yet — which the card draws as neither line.
   */
  unpushed: { count: number; repos: string[] } | null;
  /**
   * A parked Do queued for a slot (AFK-626, AFK-775): its answers saved or
   * its wait over (`lead`, from `queuedLead`), and why it has not resumed
   * (`reason`) — the card's line in Blocked. Null on every other card.
   * `heldBy` names the open needs holding it instead of a slot (AFK-2787),
   * by ref: its line then says it resumes once they close.
   */
  queued: { lead: string; reason: string; heldBy?: string[] } | null;
  /**
   * Who wrote the messages saved for its Do while it sleeps on its own
   * landing or Verify (AFK-5119), oldest first: the senders' names, null for
   * the platform's word. Line 3 leads with them. Absent on every other card.
   */
  savedFrom?: (string | null)[];
  /** Its chain of waits, where it is parked on one that runs on (AFK-1923): the card's line names where it ends. */
  chain: WaitChain | null;
  /** Its landing, where its Do sleeps on one, or on one just ended until the Do wakes (AFK-2291). */
  landing?: LandingOnCard | null;
  /**
   * Whether the ready sweep's retry pass starts it again by itself
   * (AFK-4313), judged with that pass's own predicate (`retryComingFrom`):
   * the failed-start line names a next try only where this holds.
   */
  retryComing: boolean;
  /**
   * What holds that retry once its backoff has run (AFK-5468), as a queued
   * card's reason words it: the line says it in place of a next try already
   * due. Null where nothing holds it, or no retry comes.
   */
  retryHeld?: string | null;
  /**
   * What holds its queued Verify round's next try once a failed start's
   * backoff has run (AFK-4781), read with a Verify's job, as `retryHeld` is
   * for a Do's: the Verifying line says it in place of a next try already due.
   */
  verifyHeld?: string | null;
  /**
   * The person its oldest stored question naming anyone is for (AFK-13950):
   * Waiting on people names them in its owner's place. Absent where its
   * questions name nobody.
   */
  askee?: Actor;
}

/**
 * One epic's block in an exploration's yield (AFK-1592): the epic as a row
 * wears it, how far the whole epic has come, and which of the todos it filed
 * are in it.
 */
export interface YieldEpicGroup {
  epic: TodoEpic;
  /** The whole epic, every member whoever filed it — the block's bar and its `22 of 24 done · 2 open`. */
  progress: EpicProgress;
  /** Whether this exploration made the epic. */
  created: boolean;
  /** The refs of the todos it filed that are in the epic, in filing order — rows of `todos`. */
  filed: string[];
}

/**
 * GET /api/sessions/[id]/details — the store's half of an exploration's
 * details pane (AFK-231): what it made, as each thing stands now, and the
 * trust it changed. The transcript's half (vitals, prompt, agenda) is folded
 * in the browser from the stream the chat already holds.
 */
export interface ExplorationDetails {
  /** The products it created, oldest first. */
  created: { id: string; name: string }[];
  /** The epics it created, oldest first, as a row wears one. */
  epics: TodoEpic[];
  /** The todos it filed, oldest first, each with its state and whether a session is on it. */
  todos: ExplorationYield[];
  /**
   * The yield by epic (AFK-1592): a block for each epic a todo it filed sits
   * in, whoever made it, and for each epic it created, filed into or not.
   * Its own epics come first, oldest first, then the rest in the order its
   * todos first met them. A todo in none is in no group; the pane lists it
   * last, under *Not in an epic*.
   */
  groups: YieldEpicGroup[];
  /**
   * The documents it wrote, edited or moved (AFK-233), oldest touch first,
   * each with where it lives now and the link that opens it there.
   */
  documents: (DocTouch & { where: DocWhere; href: string | null; scope?: RoleScope | null })[];
  /**
   * The designs it drew (AFK-846), from the store: its drafts, and those it
   * published that have since moved to the work it filed. Newest change first.
   */
  designs: (DesignCard & { scope?: RoleScope | null; kept?: "draft" | "plan" })[];
  /** What it has cost, as its Vitals says it — null with nothing recorded (AFK-318). */
  spend: SpendFigure | null;
  /** What its cell was asked to give it at its last start (AFK-2625): absent where its cell doesn't place by Kubernetes. */
  asks?: CellSized | null;
  /**
   * How many of each list are on products the reader holds no role on
   * (AFK-1131), cut from it: said as a count in its place. Absent where
   * nothing was cut.
   */
  hidden?: Partial<Record<"created" | "epics" | "todos" | "documents" | "designs", number>>;
}

/**
 * Where a document lives, as a row says it: a todo's ref, or the tree it is
 * in, named. `session` is a document a session keeps — a draft (AFK-234), a
 * plan (AFK-1315) or a record (AFK-100), which `plan` and `record` tell apart — and `own` says
 * whether the exploration asking is the one it is on.
 */
export type DocWhere =
  | { kind: "todo"; ref: string }
  | { kind: "product" | "client"; name: string }
  | { kind: "session"; own: boolean; record: boolean; plan: boolean };

/** GET /api/clients/[id] */
export interface ClientDetail {
  client: ClientWithProducts;
  todoPrefix: TodoPrefix;
  /**
   * The cells joined to this hub, for the client's cell picker (AFK-811); none on a Mac.
   * Every one to an Admin at All clients, and to anyone else only the one serving the client (AFK-8378).
   */
  cells: { id: string; name: string; provider: string | null; cluster: string | null }[];
  /** Whether any cell has joined this hub, to every reader, naming none: the Cell card shows wherever one has (AFK-9316). */
  cellsJoined: boolean;
}
