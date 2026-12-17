/* ---------- sessions ---------- */

import { formatDay } from "../scheduled";
import { dayKey } from "../board-calendar";
import { type Actor, ALTITUDE_JOBS, ROLE_JOBS, type RoleJob, type RoleScope, type SessionJob, TODO_SESSION_MODES } from "./jobs";
import type { Product } from "./products";
import { writesAgreement } from "./amendments";
import type { LandingState, VerificationState } from "./todos";

/** What a start off a hub meets on an account that calls a model (AFK-2282): only a cell runs one. */
export const NEEDS_A_CELL = "a session needs a cell";

/**
 * `compacting` (AFK-480) is the CLI summarising the conversation — its
 * `system/status: compacting`, whoever asked for it: a press on the pie, a
 * typed `/compact`, or the CLI's own auto-compaction mid-turn. It is a turn
 * in flight in every sense the helpers below ask about — not `needsYou`,
 * live, mid-turn — and it was `idle` before it had a name, which is how a
 * two-minute compaction read as a session waiting on you.
 */
export type SessionStatus =
  | "starting"
  | "running"
  | "awaiting_permission"
  | "idle"
  | "retrying"
  | "compacting"
  | "ended"
  | "error";

/**
 * Whether the user is in a session's turn (AFK-588, AFK-685), as its live
 * session holds it: how many turn-ends their last act still covers, whether
 * that act was typed into a turn already running, and whether the turn that
 * last ended was theirs. Kept on the session's row (AFK-741) so a server
 * that adopts the session's runner knows it too.
 */
export interface SessionPresence {
  presentFor: number;
  typedIntoTurn: boolean;
  lastTurnUsers: boolean;
  /** Who is in the turn, by person id (AFK-1040); absent on a row from before. */
  people?: string[];
}

/**
 * A message that asks the CLI to compact: `/compact`, with or without the
 * instructions it takes after it. One test, because the pie's press and a
 * typed command are the same request and are refused the same way while one
 * is already queued or running (AFK-480).
 */
export function isCompactCommand(text: string): boolean {
  return /^\/compact(\s|$)/.test(text.trim());
}

/**
 * The ball is in your court: the machine has stopped and will not move again
 * until you say something.
 *
 * `awaiting_permission` is a tool call frozen mid-flight and always counts.
 * `idle` is a turn that ended, and four unrelated situations end one — which
 * is why the rest verdict is the second argument (AFK-266). Until AFK-267
 * there was nothing to ask, so every `idle` counted; a session asking a
 * question in prose and a session waiting eight minutes on its own background
 * sweep were the same peach, and AFK-247 sat on the bell for the whole sweep.
 *
 * So: `stalled` counts, because a session that stopped without finishing or
 * asking needs a human to say what now; `waiting` and `finished` do not,
 * because nothing is wanted. One `finished` never reaches here to be let
 * through: a Do that says it has finished on a todo it has not closed is
 * demoted to `needs_you` before the verdict leaves the classifier, because
 * the todo is a record and the sign-off is only a claim about one (AFK-292,
 * `guardFinished`). **No verdict counts**, and that is the rule the
 * whole feature rests on: the twenty seconds before a classification lands, a
 * turn that said nothing to classify, a parse failure, a call that never came
 * back — all of them read exactly as they did yesterday.
 *
 * `retrying` is the near miss and is deliberately out. A session waiting out
 * an API outage has also stopped, but it will move again on its own — the
 * whole point of AFK-96 is that Claude being down stops being your
 * problem, and a buzz for it would just move the interruption earlier.
 *
 * Every surface that says "needs you" — the bell's count and label, the tab
 * badge, the row label, the status dot, the mobile strip — asks this and
 * nothing re-derives it from a status compare, because a green dot beside a
 * session the bell is counting is its own small lie. Control flow asks
 * `atRest` instead; see there for why the two parted company.
 *
 * `asks`, the session's stored cards (AFK-588), is required, and so is it
 * on every wrapper that reads this (`sessionWord`, `sessionWash`,
 * `SessionStatusDot`, `cardState`'s live summary). It defaulted to 0 once,
 * and every caller that left it out read an exploration holding a stored
 * card as quiet while the bell rang for it (AFK-593). `withLiveStatus`
 * writes it beside `rest`, so whatever carries one carries the other.
 */
export function needsYou(status: SessionStatus, rest: SessionRest | null | undefined, asks: number): boolean {
  // A stored card waiting for you (AFK-588) needs you whatever the session
  // is doing, ended included: it is today's card, held off the session.
  if (asks > 0) return true;
  if (status === "awaiting_permission") return true;
  if (status !== "idle") return false;
  if (!rest) return true;
  return rest.state === "needs_you" || rest.state === "stalled";
}

/**
 * How many explorations wait on your turn in a conversation you are in
 * (AFK-323, AFK-558, narrowed by AFK-685) — the rail's Explorations count.
 * Only where you started the turn it rests on: one the platform started (a
 * routed question, a readiness check) that ends on you is an Inbox item,
 * and so is a stored card. A standing role's session lands on its own tab
 * on its product's page (AFK-381, AFK-701), so it is not counted.
 */
export function explorationsWaiting(
  sessions: Pick<LiveSessionSummary, "userTurn" | "status" | "rest" | "altitude" | "href">[],
): number {
  return sessions.filter(
    (s) =>
      s.userTurn &&
      needsYou(s.status, s.rest, 0) &&
      (s.altitude === "product" || s.altitude === "client") &&
      // Explorations at whatever scope (AFK-829): `/explorations`, or a
      // client's or product's own.
      /^(\/[cp]\/[^/?]+)?\/explorations(\?|$)/.test(s.href ?? ""),
  ).length;
}

/**
 * Where an exploration sits on Explorations (AFK-1591, AFK-2460): it
 * follows the conversation, not the process.
 *
 * - **Open** is a conversation with you that isn't over.
 * - **Delivering** is over, with a todo it filed still open.
 * - **Done** is everything else.
 */
export const EXPLORATION_PLACES = ["open", "delivering", "done"] as const;
export type ExplorationPlace = (typeof EXPLORATION_PLACES)[number];

/**
 * How long Claude Code keeps a conversation with no activity: its
 * `cleanupPeriodDays`, read as its default, since afk passes no figure of its
 * own in the settings it spawns with (AFK-2460). An exploration on Claude
 * Code whose newest turn is older than this can no longer be resumed. A Kiro
 * conversation has no such age (AFK-9143): the hub keeps its store
 * (`kiro-store.ts`), and record retention keeps it while the exploration can
 * be revived.
 */
export const CONVERSATION_KEPT_DAYS = 30;

/**
 * How long a person's message, or their answer to one of its cards, keeps an
 * exploration in Open (AFK-2460): 98.7% of returns to one came within a day.
 */
export const WRITTEN_KEEPS_OPEN_MS = 24 * 60 * 60_000;

/**
 * How recently a role session must have stopped for a route to revive it
 * rather than start a fresh one (AFK-700): the hour the prompt cache these
 * sessions write lives for. Past it, a revival rewrites the whole
 * conversation to the cache before it does anything. The rest hold that
 * ends an idle role session (AFK-8246) waits the same hour, since staying
 * up past it keeps nothing a revive would not.
 */
export const ROLE_WARM_MS = 60 * 60_000;

/**
 * What a role's or an exploration's turn that said nothing rests on
 * (AFK-9176): `stalled`, so the idle hold and an unattended wake's replace
 * reach it, where no verdict at all left its role held off every wake.
 */
export const WORDLESS_LINE = "its last turn ended before it said anything";

/**
 * What a role's or an exploration's turn that said something rests on where
 * its rest verdict came back with none (AFK-10855): `stalled`, as a wordless
 * turn's is, since with no rest the idle hold never ended it.
 */
export const UNJUDGED_LINE = "its last turn ended, and afk couldn't tell whether it had finished";

/**
 * What the store holds of where an exploration stands (AFK-1591, AFK-2460),
 * read for every exploration at a scope at once (`explorationStandings`).
 */
export interface ExplorationStanding {
  id: string;
  createdAt: string;
  /** Where it is attached, keyed as the filter's counts are: `product:<id>` or `client:<id>`. */
  at: string;
  /** Its newest `rest` event's state, whoever started that turn, or null where it never rested. */
  lastRest: RestState | null;
  /** A person pressed End after that rest (`session_ended {by: "you"}`). */
  endedByYou: boolean;
  /** Whether the turn it last came to rest after was one a person was in (`presence_last_turn`). */
  lastTurnUsers: boolean;
  /**
   * A todo it filed is open; iced counts as open. An epic it created plays no
   * part (AFK-1618): the review wakes it once its own todos close (AFK-1319).
   */
  openWork: boolean;
  /** It holds its engine's resume handle (`cli_session_id`), which AFK-2212's `conversation_lost` clears. */
  handle: boolean;
  /** That handle is a Kiro conversation's, `sess_<uuid>` (AFK-9143), which no age cuts. */
  kiro: boolean;
  /** When a person last wrote to it: a message, or their answer to one of its cards. Null where none has. */
  writtenAt: string | null;
  /** A person pressed End after that. */
  endedSinceWritten: boolean;
  /** When its newest turn of any kind came to rest, or when it was made where none has. */
  lastTurnAt: string;
}

/**
 * Whether an exploration's conversation can still be resumed (AFK-2460):
 * afk holds its handle, and, on Claude Code, its newest turn is younger than
 * `CONVERSATION_KEPT_DAYS`. A Kiro conversation is never too old (AFK-9143).
 * `tooOld` says which half failed, for the message box's line.
 */
export function explorationResumability(
  standing: Pick<ExplorationStanding, "handle" | "kiro" | "lastTurnAt">,
  now: number = Date.now(),
): { resumable: boolean; tooOld: boolean } {
  if (!standing.handle) return { resumable: false, tooOld: false };
  const tooOld = !standing.kiro && now - Date.parse(standing.lastTurnAt) > CONVERSATION_KEPT_DAYS * 86_400_000;
  return { resumable: !tooOld, tooOld };
}

/**
 * Whether an exploration waits on you (AFK-1591, AFK-2460): it holds a
 * stored card, or its last rest reads needs you or stalled, whoever started
 * that turn (AFK-1503's Decided 7), with no person's End after it. It never
 * drops out after a quiet spell (Decided 12) — only once it can no longer be
 * resumed, which `explorationPlace` reads first.
 */
export function explorationWaitsOnYou(
  standing: Pick<ExplorationStanding, "lastRest" | "endedByYou">,
  asks: number,
): boolean {
  if (asks > 0) return true;
  return (standing.lastRest === "needs_you" || standing.lastRest === "stalled") && !standing.endedByYou;
}

/**
 * Where an exploration sits (AFK-2460, which replaced AFK-1503's option (a)):
 *
 * - **Open**: it can be resumed (`explorationResumability`), and either a
 *   person wrote to it in the last 24 hours with no person's End after that,
 *   or it waits on you (`explorationWaitsOnYou`).
 * - **Delivering**: not Open, and a todo it filed is open.
 * - **Done**: everything else.
 *
 * Whether its process is live, and who started its last turn, play no part:
 * a Do's plan announcement ending on *finished*, or the finish hold ending
 * it, leaves a conversation you are in where it was.
 *
 * One with no handle that has never come to rest is still making its first
 * turn, before Claude Code reports the handle (AFK-3679): nothing is lost
 * yet, so it is read as resumable, and its opening prompt keeps it in Open.
 * One that dies before any rest leaves Open once that prompt is a day old.
 */
export function explorationPlace(
  standing: Pick<
    ExplorationStanding,
    "lastRest" | "endedByYou" | "openWork" | "handle" | "kiro" | "writtenAt" | "endedSinceWritten" | "lastTurnAt"
  >,
  asks: number,
  now: number = Date.now(),
): ExplorationPlace {
  const firstTurn = !standing.handle && standing.lastRest === null;
  if (firstTurn || explorationResumability(standing, now).resumable) {
    const written = standing.writtenAt !== null && now - Date.parse(standing.writtenAt) < WRITTEN_KEEPS_OPEN_MS;
    if (written && !standing.endedSinceWritten) return "open";
    if (explorationWaitsOnYou(standing, asks)) return "open";
  }
  return standing.openWork ? "delivering" : "done";
}

/**
 * Whether an exploration's row needs you (AFK-1591): `needsYou` for a live
 * one, and for one that has ended, being in Open and waiting on you — a
 * stored card, or a last rest of needs you or stalled (AFK-2460). One in
 * Open only because a person wrote to it today reads its last rest's word.
 */
export function explorationNeedsYou(
  row: Pick<HarnessSession, "status" | "rest"> & { asks: number; place?: ExplorationPlace; lastRest?: RestState | null },
): boolean {
  if (needsYou(row.status, row.rest, row.asks)) return true;
  if (isLiveStatus(row.status) || row.place !== "open") return false;
  return row.lastRest === undefined || row.lastRest === null || row.lastRest === "needs_you" || row.lastRest === "stalled";
}

/**
 * The machine has stopped, whatever it stopped *for* — the status-only rule
 * `needsYou` was until AFK-266 gave it a verdict to read.
 *
 * Kept for whatever else reads "has this session stopped" generally — since
 * AFK-366 its one production caller, `watchRoute`, no longer asks this
 * question. It asks `backstopRest` instead: an origin `awaiting_permission`
 * is not `atRest` for the backstop's purpose, because it is a machine
 * holding a card, not a machine that has stopped for the Do waiting on it.
 * See `backstopRest` for why the two parted company.
 */
export function atRest(status: SessionStatus): boolean {
  return status === "awaiting_permission" || status === "idle";
}

/**
 * `watchRoute`'s own rest, narrower than `atRest` (AFK-366): idle, or gone
 * — never `awaiting_permission`.
 *
 * The backstop forwards a Do's routed questions to the user once its origin
 * "comes to rest". An origin `awaiting_permission` is blocked on a card of
 * its own, and that card is answered by the same human the forward would
 * reach — so treating it as rest does not unblock anything sooner, it just
 * turns one card into several more things on the user's slate, which is the
 * exact inverse of what the route exists for. `settleRoutesTo` holds this as
 * an invariant too, refusing to settle an `awaiting_permission` origin
 * outright regardless of caller; this is the test that decides whether to
 * reach for it at all, at each of `watchRoute`'s three checks, so a card
 * answered quickly costs no more grace than one answered slowly — the
 * ROUTE_SETTLE_MS wait is measured from actually going idle, not from
 * whatever moment a check happened to be scheduled.
 *
 * An origin genuinely stuck behind a card the user never answers now holds
 * its Do indefinitely. That risk is real and known; the right guard for it
 * is staleness (how long the origin has been blocked), not rest (whether it
 * is blocked at all), and whether to add one is left open.
 */
export function backstopRest(status: SessionStatus): boolean {
  return status === "idle" || !isLiveStatus(status);
}

/**
 * Working, or able to be worked — anything that isn't over.
 *
 * The rule sat in `SessionsList` while only the UI asked it. AFK-92 gave it a
 * second caller with no business importing a component: `list_todos` marks a
 * todo in flight, which is that todo having a session this returns true for.
 * Same reasoning as `needsYou` — a status compare written twice is two
 * definitions of live waiting to disagree.
 *
 * Written as an exclusion rather than a list, which is what made `retrying`
 * cost nothing here: a session parked on an outage is still working the todo
 * it holds, so it must keep reading as in flight.
 */
export function isLiveStatus(status: SessionStatus): boolean {
  return status !== "ended" && status !== "error";
}

/**
 * Why a session stopped, as the rest classifier answers it (AFK-267).
 *
 * `needsYou` above says the ball is in your court, and it is right about
 * `awaiting_permission` and wrong about a third of the `idle` it counts —
 * `idle` means a turn ended, and four unrelated situations end one. These are
 * those four. The classifier in `rest-verdict.ts` reads the end of the turn
 * and says which; what each one paints is AFK-266's, and what the platform
 * does about it is AFK-265's.
 *
 * `needs_you` is the tie-break, the fallback and the state every turn-end
 * already reads as, so nothing that fails here costs anybody anything new.
 */
export const REST_STATES = ["needs_you", "waiting", "finished", "stalled"] as const;

export type RestState = (typeof REST_STATES)[number];

/** What the classifier answered, and the line it gave for it. */
export interface RestVerdict {
  state: RestState;
  /** At most twelve words: what it asks, waits on, finished, or stalled on. */
  line: string;
  /**
   * What the model said before a guard overrode it, and absent when nothing
   * did. Kept so the shadow record shows how often a guard fired rather than
   * burying it in a corrected answer.
   */
  said?: RestState;
  /**
   * The end a `waiting` session named for its wait, as an ISO time
   * (AFK-14267, `stated-end.ts`): the ceiling counts past it where it is
   * later than the hour. Absent on any other rest, and on a Do's.
   */
  until?: string;
}

/**
 * The verdict as a surface reads it: what the classifier said, plus whether
 * anybody has looked since it said it (AFK-266).
 *
 * `read` exists for one state. A session that has delivered and been read has
 * nothing left to say to you, so its card goes quiet and its push is never
 * sent; one nobody has opened is the news you came to the board for. Every
 * other state is answered the same before and after reading — a question you
 * read and walked away from is still a question.
 *
 * *Read* is a viewer, and a viewer is an open transcript stream, which
 * `SessionPanel` holds only while its document is visible: eyes, not tabs.
 * Anyone watching when the verdict lands has read it by definition, which is
 * also the test the push already applies (`viewers === 0`), so the card and
 * the phone cannot disagree about the same session.
 *
 * Carried beside `status` wherever a live session is drawn, and null the
 * whole time a session is running — a verdict describes a rest.
 */
export interface SessionRest extends RestVerdict {
  /** Whether anybody has read it. */
  read: boolean;
  /**
   * Who has read it, by person (AFK-1132): what each addressee's own card
   * and push go by, so one person opening the report leaves another's news
   * in place. Absent where it was read by a viewer naming no person, or
   * before people were kept, which reads as read by everyone.
   */
  readBy?: string[];
}

/**
 * Whether this reader has read the rest (AFK-1132): anyone, where it was
 * read without a person or the reader names none; else only by their own
 * look. The ten-minute end of a finished session (ADR 0033) never asks.
 */
export function restReadFor(rest: Pick<SessionRest, "read" | "readBy">, readerId: string | null | undefined): boolean {
  if (!rest.read) return false;
  if (!rest.readBy) return true;
  return readerId ? rest.readBy.includes(readerId) : false;
}

/**
 * The background tasks a session's CLI process last said it had running
 * (AFK-1176), read back for a server adopting its runner: the process its
 * newest `init` named, by `messaging_socket_path` or the runner's stamp
 * (AFK-9520), and the newest `background_tasks_changed` since that process's
 * first init, or none where the set has not changed since. The level is sent
 * only when it changes, so a server that took the runner over would
 * otherwise count no tasks until one started or ended.
 */
export interface TaskLevel {
  process: string | null;
  /** The newest init's `messaging_socket_path` alone, the spend ledger's key. */
  socket: string | null;
  tasks: { task_type: string; description: string; ambient?: boolean; parent_task_id?: string }[];
}

/** A rest's named end (AFK-14267), where its payload holds one. */
const untilOf = (until: unknown): { until?: string } => (typeof until === "string" ? { until } : {});

/**
 * A `rest` event's payload read back as the reading it recorded (AFK-752),
 * or null where it names no state: only the verdict's own fields, since the
 * event carries the replay's record beside them.
 */
export function restOf(payload: unknown, read: boolean, readBy?: string[]): SessionRest | null {
  const p = payload as { state?: unknown; line?: unknown; said?: unknown; until?: unknown } | null;
  const isState = (v: unknown): v is RestState => REST_STATES.includes(v as RestState);
  if (!p || !isState(p.state)) return null;
  return {
    state: p.state,
    line: typeof p.line === "string" ? p.line : "",
    ...(isState(p.said) ? { said: p.said } : {}),
    ...untilOf(p.until),
    read: read || (readBy?.length ?? 0) > 0,
    ...(!read && readBy?.length ? { readBy } : {}),
  };
}

/**
 * The people a row's `rest_read_people` says read the rest at `restSeq`
 * (AFK-1132): `{seq, people}`, counted only where it was written at or after
 * that rest. Undefined where it says nothing about this one.
 */
export function readersAt(stored: unknown, restSeq: number | string): string[] | undefined {
  const v = (typeof stored === "string" ? JSON.parse(stored) : stored) as { seq?: unknown; people?: unknown } | null;
  if (!v || !Array.isArray(v.people) || Number(v.seq ?? -1) < Number(restSeq)) return undefined;
  return v.people.filter((p): p is string => typeof p === "string");
}

/**
 * Where a session was with the ask nudge, as its events tell a server that
 * adopts its runner (AFK-862): when it came to rest, and how many turns have
 * begun since it was last nudged, or null where it never was.
 */
/** One event that may have woken a session, as `wakesSince` reads it (AFK-861). */
export interface SessionWake {
  type: string;
  payload: Record<string, unknown>;
  at: string;
}

/** How many events `wakesSince` reads per session in one statement, newest first; it pages back by as many again until its caller's turn is whole (AFK-8984). */
export const WAKES_PER_SESSION = 20;

export interface AskNudgeRecord {
  restedAt: string | null;
  turnsSinceNudge: number | null;
  /**
   * Every turn after the nudge's own came to rest carried (AFK-998): a peer's
   * message or a routed question standing on the rest the nudge was answered
   * on, so it is still that rest. False where any was judged, or never nudged.
   */
  carriedSinceAnswer: boolean;
  /**
   * Turns begun since a `no_wake_told` written after the newest `ask_nudged`
   * (AFK-3840), or null where none was: the message a server adopting the
   * Do must not send again.
   */
  turnsSinceNoWake?: number | null;
  /**
   * A `ceiling_told` written since the session's newest rest that waited on
   * no real task (AFK-13477): the hour ceiling told this Do its task had run
   * an hour, and it has rested on a real task since, so its next firing
   * parks it rather than telling it again.
   */
  ceilingTold?: boolean;
}

/**
 * How many turns began across these statuses, in order: each `running` that
 * follows `idle` or `starting` (AFK-862). The first is only what came before.
 */
export function turnsBegun(statuses: string[]): number {
  let n = 0;
  for (let i = 1; i < statuses.length; i++) {
    if (statuses[i] === "running" && (statuses[i - 1] === "idle" || statuses[i - 1] === "starting")) n++;
  }
  return n;
}

/**
 * Whether every turn after the first across these events — statuses and
 * `rest` events in order, from the status before an `ask_nudged` — came to
 * rest carried (AFK-998): its last `rest` says `carried`. A turn that left
 * no rest, or a carried rest a later judgement replaced, is not. False with
 * fewer than two turns, where there is nothing carried to speak of.
 */
export function carriedSinceFirstTurn(events: { status?: string; carried?: boolean }[]): boolean {
  let turns = 0;
  let previous: string | undefined;
  const carried: (boolean | undefined)[] = [];
  for (const e of events) {
    if (e.status !== undefined) {
      if (e.status === "running" && (previous === "idle" || previous === "starting")) turns++;
      previous = e.status;
    } else if (turns >= 2) {
      carried[turns] = e.carried === true;
    }
  }
  if (turns < 2) return false;
  for (let t = 2; t <= turns; t++) if (carried[t] !== true) return false;
  return true;
}

/**
 * A session live on a todo, as every surface that draws one carries it: the
 * board's cards, the backlog's rows and a product's own todo list.
 *
 * Live in the sense the manager means it — a stored status would paint every
 * todo ever started as forever in flight (TODO-56) — and since AFK-266 the
 * verdict rides with it, because a surface holding the status without it can
 * only ever read `idle`.
 */
export interface TodoSessionSummary {
  id: string;
  status: SessionStatus;
  mode: StoredTodoMode;
  /**
   * Why it stopped, once the classifier has said (AFK-266) — null while it
   * works, and null for the seconds between a turn ending and the verdict
   * landing, which every surface reads as `needs you`.
   */
  rest: SessionRest | null;
  /** Its stored cards still waiting for you (AFK-588), raised in a turn you didn't start. */
  asks: number;
}

/**
 * The word a surface puts at the end of a row or a band for each rest state.
 *
 * One map because the bell's rows, the mobile strip, an Activity card and a
 * ref's hover card all say it, and a card reading `waiting` beside a bell
 * row reading `idle` for the same session is the drift this replaces.
 */
export const REST_WORD: Record<RestState, string> = {
  needs_you: "needs you",
  waiting: "waiting",
  finished: "finished",
  stalled: "stalled",
};

/**
 * The name a session started from a prompt is born with: the prompt itself,
 * cut at sixty characters. Until the session names itself with `set_title`
 * (AFK-175) this is all its title is.
 */
export function titleFromPrompt(prompt: string): string {
  return prompt.length > 60 ? prompt.slice(0, 57) + "…" : prompt;
}

/**
 * The name a codebase pass is born with (AFK-191): the one thing that
 * tells one pass from the next.
 *
 * Every other session above a todo is titled from its prompt and renames
 * itself once it knows what it is. A pass cannot — it is started from
 * `ARCH_PASS_PROMPT`, so `titleFromPrompt` would give every pass in the
 * product's history the same sixty characters, and what it is was never in
 * doubt: its card already says `architecture`. So the platform writes the
 * date and the briefing asks the pass for no name at all.
 *
 * Spelled with `formatDay`, the app's one spelling of a day, so the row reads
 * as the board does.
 */
export function architecturePassTitle(now: Date = new Date()): string {
  return `${PASS_LABEL.architecture} · ${formatDay(dayKey(now))}`;
}

/**
 * A platform wake's title: the label, dated — never derived from the
 * prompt, the same shape `architecturePassTitle` is and for the same reason
 * (AFK-191): a wake fires more than once, and the prompt alone would name
 * every one of a role's sessions identically. Here rather than in
 * `wakes.ts`, so `job-profiles.ts`, which the store reads, loads no prompt
 * (AFK-5227).
 */
export function wakeTitle(label: string, now: Date = new Date()): string {
  return `${label} · ${formatDay(dayKey(now))}`;
}

/**
 * Whether this session's title is still only its prompt's opening — so a
 * surface with room shows the prompt whole in the name's place, as every
 * surface did before a session could name itself.
 *
 * The other half of `promptBeneath`, and the half a pass changed (AFK-191):
 * both used to be answered by one call, because a null `promptBeneath` could
 * only mean the title *was* the prompt. A session the platform named has
 * neither — a name of its own, and nothing to draw beneath it.
 */
export function stillUnnamed(title: string, prompt: string | null | undefined): boolean {
  return !!prompt && title === titleFromPrompt(prompt);
}

/**
 * A restart would cut this session off in the middle of something: live, and
 * not at rest. `idle` is the one live status that loses nothing — a turn that
 * ended is picked up again by speaking to it — so it never holds a release
 * back. `awaiting_permission` does, unlike in `needsYou`: the tool call it is
 * frozen on dies with the process (AFK-159).
 */
export function isMidTurn(status: SessionStatus): boolean {
  return isLiveStatus(status) && status !== "idle";
}

/**
 * The three altitudes a session can attach at: a client (its portfolio and its
 * own docs), a product (the whole thing — grilling the ask into todos, writing
 * its docs, running a codebase pass), or one of its todos.
 *
 * There was a fourth, an epic's Chat (AFK-258), which no session ever used;
 * AFK-661 took it out. The `sessions` table's CHECK still admits `epic`,
 * because rebuilding the table to forbid a value no row holds buys nothing.
 */
export const SESSION_ALTITUDES = ["client", "product", "todo"] as const;

export type SessionAltitude = (typeof SESSION_ALTITUDES)[number];

export type TodoSessionMode = (typeof TODO_SESSION_MODES)[number];

/**
 * What a stored todo session row says it was: `do`, or the name of a job that
 * is gone — `chat`, or one of the four the line ran — kept as written so the
 * session's pill and title still say it.
 */
export type StoredTodoMode = TodoSessionMode | RetiredTodoMode;

/** The jobs a todo session could once be started for, which stored rows still name. */
export type RetiredTodoMode = "chat" | "refine" | "design" | "architect" | "implement";

/**
 * Whether a stored todo session is history only — a job nothing starts or
 * revives any more (AFK-661). A row with no mode is from before there were
 * modes, and was always a Do.
 */
export function isRetiredMode(mode: StoredTodoMode | null): boolean {
  return mode !== null && mode !== "do";
}

/**
 * Whether a message can bring this session back: it recorded the CLI's
 * resume handle, and it is not a todo session of a retired job. Migration 94
 * cleared the handle on every such row, so the second half is the floor
 * beneath it rather than the rule.
 */
export function isResumable(session: Pick<HarnessSession, "altitude" | "mode" | "cliSessionId">): boolean {
  return session.cliSessionId !== null && !(session.altitude === "todo" && isRetiredMode(session.mode));
}

export type AltitudeJob = (typeof ALTITUDE_JOBS)[number];

/*
 * What the store reads of a job (AFK-5227), here so the store needs no
 * `job-profiles.ts`. Each profile's flag there says the same of its job, and
 * `job-profiles.test.ts` holds the two alike.
 */

/** The jobs whose spend serves the round a session claimed (`spendsOnRound`, AFK-1748), as `sessions.mode` holds them. */
export const ROUND_JOBS: readonly SessionJob[] = ["verify"];

/** The jobs listed apart from Explorations: a standing role, on its own tab, a Verify (`offExplorations`, AFK-1746), a click op's driver (AFK-10220) and afk's go-ahead check (AFK-10942). */
export const OFF_EXPLORATIONS: readonly SessionJob[] = [...ROLE_JOBS, "verify", "click_op", "go_ahead"];

/** The jobs minted no ref of their own (`mintsNoRef`, AFK-1746): a Verify goes by the ref of what it verifies, a click op's driver by its click op's, afk's go-ahead check by its Do's todo (AFK-10942). */
export const REFLESS_JOBS: readonly SessionJob[] = ["verify", "click_op", "go_ahead"];

/**
 * The job a product session row's mode marks (AFK-336): every job but
 * `explore` is written on its row, so an unmarked or unknown mode is an
 * exploration — which is every row written before there was a second job.
 */
export function productJobOf(mode: string | null): SessionJob {
  return mode && mode !== "do" && (ALTITUDE_JOBS as readonly string[]).includes(mode) ? (mode as SessionJob) : "explore";
}

export function isRoleJob(value: unknown): value is RoleJob {
  return (ROLE_JOBS as readonly unknown[]).includes(value);
}

/**
 * The product jobs a default owner never owns (AFK-13838): a Verify, a click
 * op's driver and the go-ahead check ask nobody anything. Every other
 * product session that no person started takes the product's default owner
 * from the start: a role's, a pass, an exploration nobody typed into.
 */
export const TAKES_NO_DEFAULT_OWNER = ["verify", "click_op", "go_ahead"] as const satisfies readonly SessionJob[];

/** Whether a product session of this job, with no person behind it, takes the product's default owner. */
export function takesDefaultOwner(mode: string | null | undefined): boolean {
  return !(TAKES_NO_DEFAULT_OWNER as readonly string[]).includes(productJobOf(mode ?? null));
}

/**
 * Each role's tab on its product's page (AFK-701), as `?tab=` spells it: one
 * tab per role switched on, after Overview, Docs and Todos.
 */
export const ROLE_TAB: Record<RoleJob, string> = {
  product_manager: "product-manager",
  ux_manager: "ux-manager",
  tech_lead: "tech-lead",
  ops_manager: "ops-manager",
  security_lead: "security-lead",
  delivery_lead: "delivery-lead",
  architect: "architect",
};

/**
 * What each role answers from, by title (AFK-335's plan).
 * A role's documents are owned by
 * the role itself — `documents.role_job` (AFK-372's *Documents a role owns*,
 * AFK-374) — rather than filed in a folder in the product's tree; this todo
 * creates the convention and the briefing's reading of it, not the documents
 * themselves: a role woken before one exists says so rather than inventing
 * its content. `product_manager` carries only the Roadmap now — Acceptance
 * criteria is a nullable column on todos and epics (AFK-375), not a
 * document.
 */
export const ROLE_DOCS: Record<RoleJob, string[]> = {
  product_manager: ["Roadmap"],
  ux_manager: ["UX standard"],
  tech_lead: ["Verification standard", "Quality register"],
  ops_manager: ["Ops policy"],
  security_lead: ["Security standard"],
  delivery_lead: ["Balance standard"],
  architect: ["Architecture"],
};

/**
 * Whether a role's document on a product goes in an installation's export
 * (AFK-4411): one `ROLE_DOCS` names for its role (the policies and the
 * Architecture). The product manager's Roadmap and the roles' working notes
 * stay out: they go stale offline. The lander's export and the park check
 * (AFK-12716) both read it.
 */
export function installationRoleDoc(job: string, title: string): boolean {
  if (job === "product_manager") return false;
  return ((ROLE_DOCS as Record<string, string[]>)[job] ?? []).some((t) => t.toLowerCase() === title.toLowerCase());
}

/**
 * The ops manager's one document (AFK-437, adr/0046): the standard it judges
 * promotions and questions against, which changes only when the user accepts
 * a recommendation. Named once because the write gate in `tools/docs.ts` and
 * migration 65's rename key on it. It was "Mandate" until AFK-437.
 */
export const OPS_POLICY_TITLE = "Ops policy";

/**
 * The ops manager's Ops reference (AFK-6984): a role document of its own,
 * beside Ops lessons, naming the resources, identities, namespaces, scripts
 * and steps each rule of the Ops policy covers. Its writes park no card, and
 * it never allows what the policy doesn't. Only that product's ops manager
 * writes a document under this title on a product (`tools/docs.ts`), and a
 * new version wakes the product's Security lead to read it against the
 * policy, at most once a day (`ops-reference-sweep.ts`).
 */
export const OPS_REFERENCE_TITLE = "Ops reference";

/**
 * The architect's Architecture reference (AFK-7225): a role document of its
 * own, beside the signed Architecture, holding each element's evidence cell,
 * keyed by alias, and the keys *Counted, not drawn*. Its writes park no card;
 * the shape gate, the weekly check and check_views count a key cited in
 * either document. Where it disagrees with the Architecture, the
 * Architecture holds.
 */
export const ARCHITECTURE_REFERENCE_TITLE = "Architecture reference";

/**
 * The tech lead's Quality reference (AFK-7225): a role document of its own,
 * beside the signed Quality register, with one row per numbered quality
 * naming what holds it at landing and what reads it in production, and no
 * quality, target or owner of its own (`register-shape.ts`). Its writes park
 * no card. Where it disagrees with the register, the register holds.
 */
export const QUALITY_REFERENCE_TITLE = "Quality reference";

/**
 * Each role's reference by title (AFK-6984, AFK-7225): only that role's own
 * session on a product writes a document under it there, and its create
 * lands among the role's own documents (`tools/docs.ts`).
 */
export const ROLE_REFERENCE_TITLES: Partial<Record<RoleJob, string>> = {
  ops_manager: OPS_REFERENCE_TITLE,
  architect: ARCHITECTURE_REFERENCE_TITLE,
  tech_lead: QUALITY_REFERENCE_TITLE,
};

/** The role whose reference a title names, or undefined. */
export function referenceRoleOf(title: string): RoleJob | undefined {
  return (Object.keys(ROLE_REFERENCE_TITLES) as RoleJob[]).find((r) => ROLE_REFERENCE_TITLES[r] === title);
}

/**
 * The ops manager's signed document on an unmanaged product (AFK-2654), in
 * place of the Ops policy: there are no deliveries or environments there to
 * license, and it licenses what afk does in the team's own tools instead.
 * Signed as the Ops policy is (`signedDocTitle`).
 */
export const WORKING_AGREEMENT_TITLE = "Working agreement";

/**
 * The security lead's one document (AFK-992): the Security standard, which,
 * like the Ops policy, changes only when the user accepts the write on a
 * card. It is one of the three signed documents delivery reads (AFK-988's
 * plan, Decided 9).
 */
export const SECURITY_STANDARD_TITLE = "Security standard";

/**
 * The Delivery lead's one document (AFK-1189, P9 of AFK-1179's plan): the
 * balance standard it orders upkeep against. It drafts it on its first run,
 * and like the Security standard it changes only when the user accepts the
 * write on a card. Until one is accepted the role orders nothing and asks
 * no one.
 */
export const BALANCE_STANDARD_TITLE = "Balance standard";

/**
 * The tech lead's signed document (AFK-1743, T2 of AFK-1676's plan): each
 * quality the product holds, with its target, what holds it at landing, what
 * reads it in production, and its owner. Like the Security standard it
 * changes only when the user accepts the write on a card. Unlike the other
 * signed documents, while the tech lead is off on its product any session on
 * that product may write it, still only through the card, so a product whose
 * tech lead is not on can have one (`tools/docs.ts`'s `requireWritable`).
 */
export const QUALITY_REGISTER_TITLE = "Quality register";

/**
 * The architect's signed document (AFK-2427, P2 of AFK-2399's plan): the
 * product's shape in three views of C4, each a Mermaid diagram in C4's own
 * syntax with a table of its elements and their evidence. Like the Security
 * standard it changes only when the user accepts the write on a card. It is
 * found by its role (`role_job`), never by title alone, so a product's own
 * tree document titled *Architecture* is a different document.
 */
export const ARCHITECTURE_TITLE = "Architecture";

/** The architect's page's read (AFK-2427): `/api/products/[id]/architect`. */
export interface ArchitectPayload {
  /** Its Architecture, signed or not, found by its role. */
  doc: { id: string; content: string; acceptedAt: string | null } | null;
  /**
   * Its first drawing, waiting in the Inbox on an open trust todo (AFK-3547):
   * the item's key, the trust todo's ref, the drawing as filed, and whether
   * it is still waiting for an answer or has been answered and waits on a
   * person; null where none is. While it waits (AFK-3549), `why` is what the
   * architect said it read and found, its trust todo's body, `repos` how many
   * repos the product has, and `read` each repo's main commit when it was
   * filed, where git could answer, as the review says what it drew.
   */
  baseline: { item: string; ref: string; content: string; at: string; answered: boolean; why: string; repos: number; read: { repo: string; commit: string }[] } | null;
  /** Each Architecture change waiting in the Inbox, by its trust todo. */
  /** Each waits on the user, alone or, where `proposal` names it, inside the product manager's proposal that carries it (AFK-2432). */
  changes: { ref: string; title: string; at: string; proposal?: string }[];
  checkIntervalDays: number;
  checkedAt: string | null;
  drift: { gone: string[]; undrawn: string[]; relationships?: string[]; unrecorded?: string[]; unmarked?: true } | null;
  kickedOffAt: string | null;
  live: boolean;
  /** What this product uses from other products and gives them (AFK-2428), as recorded. */
  relationships: RelationshipView[];
  /** The lane check's last verdict, and the repo pairs that change together (AFK-2434). */
  lane: LaneVerdict | null;
  pairs: PairReading[];
}

/** What a relationship between two products gives (AFK-2428). */
export const RELATIONSHIP_KINDS = ["api", "data", "hosting", "access", "other"] as const;

export type RelationshipKind = (typeof RELATIONSHIP_KINDS)[number];

/** Each kind as the page and the Inbox name it. */
export const RELATIONSHIP_KIND_LABEL: Record<RelationshipKind, string> = {
  api: "API",
  data: "Data",
  hosting: "Hosting",
  access: "Access",
  other: "Other",
};

/**
 * The roles a relationship of this kind is consulted with (AFK-2428): the
 * architect always, the ops manager on hosting, the Security lead on access
 * and data. A record may name others beside them.
 */
export function relationshipRoles(kind: RelationshipKind, others: readonly RoleJob[] = []): RoleJob[] {
  const roles: RoleJob[] = ["architect"];
  if (kind === "hosting") roles.push("ops_manager");
  if (kind === "access" || kind === "data") roles.push("security_lead");
  for (const r of others) if (!roles.includes(r)) roles.push(r);
  return roles;
}

/**
 * One relationship between two products of a client (AFK-2428, P3 of
 * AFK-2399's plan): what the provider gives the consumer. Written only by an
 * accepted Architecture change, `product_relationships`.
 */
export interface Relationship {
  id: string;
  providerId: string;
  consumerId: string;
  kind: RelationshipKind;
  /** What crosses, in a line. */
  crosses: string;
  /** Where it is defined: a repo path or a URL; empty where none is named. */
  contract: string;
  /** Path globs in the provider's repos whose change touches it. */
  evidence: string[];
  /** The roles consulted on it, the kind's own first. */
  roles: RoleJob[];
  /** The product whose architect recorded it: the provider's, or the consumer's where the provider had none. */
  recordedBy: string;
  amendmentId: string | null;
  acceptedAt: string;
  /** The person whose Accept wrote it, and their name then; null where no person did. */
  acceptedBy: Actor | null;
  /** Which ref counts as a release, where the provider is unmanaged and its contract is watched (AFK-2660); null where it isn't. */
  release: RelationshipRelease | null;
  /** The release the consumer is on, where a release ref is named. */
  pin: RelationshipPin | null;
  /** What the contract sweep last read in the provider's mirror (AFK-2660), and whom it woke. */
  watch: RelationshipWatch | null;
  /** What the consumer's architect last said a release means. */
  releaseRead: RelationshipReleaseRead | null;
}

/**
 * Which ref of an unmanaged provider's mirrored repo counts as a release
 * (AFK-2660, U12 of AFK-2418's plan): its default branch, where only a
 * commit that changes the contract's path counts, or tags matching a glob,
 * ordered by version as git's `v:refname` orders them.
 */
export type RelationshipRelease = { repo: string; ref: "main" } | { repo: string; ref: "tags"; pattern: string };

/**
 * The release a consumer is on: a tag, or a commit of the provider's
 * default branch. The relationship's write names the first; the consumer's
 * architect moves it, naming the consumer's commit and the file that shows
 * the new version (`commit` and `file`, null on the write's own pin).
 */
export interface RelationshipPin {
  release: string;
  commit: string | null;
  file: string | null;
  at: string;
}

/** The newest release the sweep read past or at the pin, with the ones between, and the release it last woke the consumer's architect for. */
export interface RelationshipWatch {
  newest: string;
  newestAt: string;
  /** The releases past the pin before the newest, oldest first. */
  between: string[];
  /** Whether the newest is past the pin. */
  past: boolean;
  /** Whether the contract's path changed from the pin to the newest; null where it couldn't be read. */
  contractChanged: boolean | null;
  wokeFor: string | null;
  wokeAt: string | null;
}

/** What the consumer's architect said a release means: a phrase that follows "the <consumer> architect". */
export interface RelationshipReleaseRead {
  release: string;
  finding: string;
  at: string;
}

/**
 * A relationship write an Architecture change carries (AFK-2428): `set`
 * records it, or edits the one already recorded for its provider, consumer
 * and kind; `remove` takes that one away. Checked as drafted, applied by
 * the change's Accept in the same transaction as its text.
 */
export type RelationshipWrite =
  | {
      action: "set";
      providerId: string;
      consumerId: string;
      kind: RelationshipKind;
      crosses: string;
      contract: string;
      evidence: string[];
      /** Every role consulted, the kind's own included. */
      roles: RoleJob[];
      /**
       * Which ref counts as a release (AFK-2660): null takes it away; absent
       * (as on a write drafted before it) leaves what is recorded.
       */
      release?: RelationshipRelease | null;
      /** The consumer's first pin, with a release ref; absent keeps the one recorded. */
      pin?: string;
    }
  | { action: "remove"; providerId: string; consumerId: string; kind: RelationshipKind };

/** A relationship as a page or a tool shows it: each end by name. */
export interface RelationshipView extends Relationship {
  provider: { id: string; name: string; slug: string };
  consumer: { id: string; name: string; slug: string };
}

/**
 * A client's landscape (AFK-2433): its products, and the accepted
 * relationships among them, as *How its products connect* on its Overview
 * draws them. A person is sent only the products they read, and only the
 * relationships whose both ends they read.
 */
export interface ClientLandscape {
  /** `managed` is false on a product another team runs (AFK-2661), which the drawing outlines dashed; absent on one afk runs. */
  products: { id: string; name: string; slug: string; archived: boolean; managed?: false }[];
  relationships: RelationshipView[];
}

/** What a role consulted on a relationship's change answers (AFK-2429). */
export const CONSULT_VERDICTS = ["agree", "object"] as const;

export type ConsultVerdict = (typeof CONSULT_VERDICTS)[number];

/**
 * One role a consultation asked, on the product at the relationship's other
 * end (AFK-2429): `asked` holds the consultation until it gives its verdict;
 * `off` (not taking questions there) and `unreachable` (on, and the question
 * couldn't reach it) hold nothing, and the card says nobody was asked.
 */
export interface ConsultationAsk {
  productId: string;
  productName: string;
  role: RoleJob;
  state: "asked" | "off" | "unreachable";
  verdict: ConsultVerdict | null;
  words: string | null;
  askedAt: string;
  answeredAt: string | null;
}

/** A relationship by its key, as a consultation on a touching change names it. */
export interface RelationshipKey {
  providerId: string;
  consumerId: string;
  kind: RelationshipKind;
}

/**
 * A consultation (AFK-2429, P4 of AFK-2399's plan): the roles on the other
 * side of a relationship asked before its change reaches the user. About an
 * Architecture change's relationship writes (`amendment`), bound to the
 * amendment once filed, or about a change touching recorded relationships
 * without changing them (`change`), recorded against its todo and branch so
 * its Verify reads it.
 */
export interface Consultation {
  id: string;
  /** The product whose architect asks. */
  productId: string;
  sessionId: string | null;
  subject: "amendment" | "change";
  /** What changes and why, as the asker put it to each role. */
  what: string;
  writes: RelationshipWrite[];
  touches: RelationshipKey[];
  todoId: string | null;
  branch: string | null;
  amendmentId: string | null;
  createdAt: string;
  asks: ConsultationAsk[];
}

/** Whether every role a consultation reached has answered. */
export function consultationAnswered(c: Pick<Consultation, "asks">): boolean {
  return c.asks.every((a) => a.state !== "asked" || a.verdict !== null);
}

/** The architect's record on a product (AFK-2427, `architect_state`). */
export interface ArchitectState {
  productId: string;
  /** The weekly check's interval, in whole days: 7 unless a person set another. */
  checkIntervalDays: number;
  /** When the check last ran, by its clock or by hand. */
  checkedAt: string | null;
  /** What it last found, or null where it found the views true. */
  drift: { gone: string[]; undrawn: string[]; relationships?: string[]; unrecorded?: string[]; unmarked?: true } | null;
  /** When drift last woke the role to draft its amendment. */
  driftWokeAt: string | null;
  /** When the kick-off last woke it to draw a baseline. */
  kickedOffAt: string | null;
  /** The lane check's last verdict (AFK-2434), null where it never found a lane under pressure or never ran. */
  lane: LaneVerdict | null;
  laneReadAt: string | null;
  /** What was last told of the lane, by key, and when. */
  laneToldKey: string | null;
  laneToldAt: string | null;
  /** Repo pairs that change together in more than one change in three, as the last check read them, and the keys already told. */
  pairs: PairReading[];
  pairsTold: string[];
  /** When it was last told to bring a drawing into the form (AFK-5354): a waiting first draft, or an accepted Architecture marking edges in its diagrams. */
  redrawToldAt: string | null;
}

/**
 * The role documents only the user's acceptance changes: a write to one
 * parks on the user's card and stamps `acceptedAt` once accepted. The other
 * roles' documents their role writes freely.
 */
export const SIGNED_ROLE_DOCS: Partial<Record<RoleJob, string>> = {
  ops_manager: OPS_POLICY_TITLE,
  security_lead: SECURITY_STANDARD_TITLE,
  delivery_lead: BALANCE_STANDARD_TITLE,
  tech_lead: QUALITY_REGISTER_TITLE,
  architect: ARCHITECTURE_TITLE,
};

/**
 * A role's signed document on one product, by title: `SIGNED_ROLE_DOCS`'s,
 * except the ops manager's on an unmanaged product, which is its Working
 * agreement (AFK-2654). Every reader that finds a signed document by its
 * title asks here, so the two never disagree about which one a product has.
 */
export function signedDocTitle(role: RoleJob, managed: boolean): string | undefined {
  return writesAgreement({ managed }, role) ? WORKING_AGREEMENT_TITLE : SIGNED_ROLE_DOCS[role];
}

/**
 * What an `ask_questions` question is about (AFK-339), on a product with
 * roles: the third reader adr/0022's route gained once it became
 * Do → origin → role → user. A Do marks it; an unmarked question is
 * classified (`question-kind.ts`) rather than left to default silently.
 *
 * Its own vocabulary rather than `RoleJob` reused directly — `verification`
 * reads as what the kind is about where `tech_lead` reads as who is
 * accountable for it, and the two do not share a name for any of the four —
 * so `QUESTION_KIND_ROLE` is the one place the two vocabularies meet.
 */
export const QUESTION_KINDS = ["product", "ux", "verification", "ops", "security", "architecture"] as const;

export type QuestionKind = (typeof QUESTION_KINDS)[number];

export function isQuestionKind(value: unknown): value is QuestionKind {
  return (QUESTION_KINDS as readonly unknown[]).includes(value);
}

/** What each kind is about, in the plan's own words (AFK-335's *The route*). */
export const QUESTION_KIND_MEANING: Record<QuestionKind, string> = {
  product: "scope, priority, the draw gate",
  ux: "how a screen looks and behaves, wording, layout",
  verification: "what proves it, how the code is organised",
  ops: "a command, an environment, timing, blast radius",
  security: "secrets, exposure of data, dependencies, auth",
  architecture: "the product's shape: what it runs, what it talks to, where each part runs",
};

/** The role accountable for each kind — the route policy's one lookup (`route-policy.ts`). */
export const QUESTION_KIND_ROLE: Record<QuestionKind, RoleJob> = {
  product: "product_manager",
  ux: "ux_manager",
  verification: "tech_lead",
  ops: "ops_manager",
  security: "security_lead",
  architecture: "architect",
};

/**
 * Who a platform wake (`wakeRole`, AFK-341) starts a role session on: a
 * product, whose five roles are the only ones there are.
 */
export type WakeOwner = { altitude: "product"; id: string };

/** The job a platform wake can target. */
export type WakeJob = RoleJob;

/**
 * What `wakeRole` reports: which session it started, or why it started none.
 * `skill-off`: its task names a skill the job's profile does not hold
 * (AFK-1103), a platform bug rather than a state to wait out; `skills`
 * names them, so the refusal can (AFK-1599). `adopting`: the server has just
 * restarted and has not yet adopted every runner it spared, any of which may
 * hold this role's live session (AFK-2030), so it is refused until adoption
 * settles, a few seconds at most.
 */
export type RoleWakeResult =
  | { ok: true; sessionId: string }
  /** On the integration tier, a clock's wake recorded rather than started (AFK-2459): handled, with no session. */
  | { ok: true; sessionId: null; quiet: string }
  /** `holder`: the live session that refused it, where one did, never another wake under way (AFK-9568). */
  | { ok: false; reason: "already-live"; holder?: string }
  | { ok: false; reason: "adopting" | "role-off" | "paused" }
  /** The product is archived, or its slug is one no cell runs (AFK-10741): nothing it would start can run, so its callers drop the wake. */
  | { ok: false; reason: "product-off"; why: string }
  | { ok: false; reason: "skill-off"; skills: string[] }
  /** A wake marked `waitsForMoney` while money is tight (AFK-1948): why, as `moneyWait` says it. */
  | { ok: false; reason: "money"; why: string }
  /**
   * Every account in the role's pool is held (AFK-3440): `PoolHeld`'s line, and when the first comes back.
   * `room`: no account has room for it once the sessions running there are counted (AFK-12491), `why` its reason, R.
   */
  | { ok: false; reason: "held"; why: string; backAt: string | null; room?: true };

/**
 * A refused wake that no retry would mend (AFK-2070, AFK-10741): the role or
 * a skill it needs is off, or its product is archived or unrunnable. Its
 * words are dropped rather than said again every minute.
 */
export function refusedForGood(reason: string): boolean {
  return reason === "role-off" || reason === "skill-off" || reason === "product-off";
}

/**
 * The passes put on a schedule (AFK-335's plan: "a schedule setting... per
 * product and per pass, architecture, UX"; the security pass since AFK-992;
 * the operations pass since AFK-2878). `PassKind` names them; the records
 * below are the pass-specific config `wakeRole` is generic over.
 */
export const PASS_KINDS = ["architecture", "ux", "security", "operations"] as const;

export type PassKind = (typeof PASS_KINDS)[number];

/**
 * The passes whose unattended run walks only what changed since their last
 * stamp, alone (AFK-1906; a demo's preparation ran them so before, AFK-536):
 * `SCHEDULED_PASS_TASK`. The security pass is not one (AFK-992): it sweeps
 * the product as a whole on its own schedule.
 */
export const SCHEDULED_PASS_KINDS = ["architecture", "ux"] as const;

export type ScheduledPassKind = (typeof SCHEDULED_PASS_KINDS)[number];

/** Which role runs each pass — the tech lead the architecture one, the UX manager its own (AFK-335's plan, *Wakes*), the security lead the security one. */
export const PASS_ROLE: Record<PassKind, RoleJob> = {
  architecture: "tech_lead",
  ux: "ux_manager",
  security: "security_lead",
  operations: "ops_manager",
};

/**
 * The operations pass's schedule on every product unless changed (AFK-2878,
 * Decided 10 of AFK-2852's plan): every 4 weeks, besides the runs a new
 * serving place makes due. The column's own default, read where a row
 * predates it.
 */
export const OPERATIONS_PASS_DAYS = 28;

/** Which product field holds a pass's schedule, in whole days — the schedule sweep's and the card's one lookup. */
export const PASS_INTERVAL_FIELD = {
  architecture: "archPassIntervalDays",
  ux: "uxPassIntervalDays",
  security: "securityPassIntervalDays",
  operations: "operationsPassIntervalDays",
} as const satisfies Record<PassKind, keyof Product>;

/** Which product field holds when a pass last stamped. */
export const PASS_LAST_AT_FIELD = {
  architecture: "lastArchPassAt",
  ux: "lastUxPassAt",
  security: "lastSecurityPassAt",
  operations: "lastOperationsPassAt",
} as const satisfies Record<PassKind, keyof Product>;

/** Whether a pass's unattended run is a scheduled pass (AFK-1906) — never the security pass. */
export function isScheduledPass(pass: PassKind): pass is ScheduledPassKind {
  return (SCHEDULED_PASS_KINDS as readonly string[]).includes(pass);
}

/** A pass's label — becomes its session's dated title via `wakeTitle`. */
export const PASS_LABEL = {
  architecture: "Codebase pass",
  ux: "UX pass",
  security: "Security pass",
  operations: "Operations pass",
} as const satisfies Record<PassKind, string>;

/**
 * The tools a scheduled pass is spawned without (AFK-747, AFK-1906): each
 * hands work to a subagent. A pass that runs daily covers a day's commits,
 * and from 9 Oct
 * one product's codebase pass fanned that out to five Opus subagents at
 * several times the cost of walking it alone. The skill says so too, but a
 * rule held only in an agent's own instructions gets read past (AFK-464).
 * `Task` is the Agent tool's older name.
 */
export const SCHEDULED_PASS_DISALLOWED_TOOLS: readonly string[] = ["Agent", "Task", "Workflow"];

/**
 * The tools every session is spawned without (AFK-1120). `AskUserQuestion`
 * goes straight to the user, past routing, the ops manager and the checks
 * `ask_questions` makes on handing an act to the user, and nothing stores it
 * when nobody is watching: on 15 Oct 2026 one in a Do's turn the user had
 * started held afk's only Do slot unseen for hours, outside the Inbox and
 * outside AFK-893's clock. Every question is an `ask_questions` card instead.
 */
export const SESSION_DISALLOWED_TOOLS: readonly string[] = ["AskUserQuestion"];

/**
 * The tools a Do is spawned without, beside every session's (AFK-12951).
 * Claude Code holds a `ScheduleWakeup` while a background task runs and its
 * input stays open, as afk keeps it: the wake fires only once the task ends,
 * whose own notice wakes the session anyway. So beside a job a Do's fallback
 * never fires, and with none running `rest_until` does the same and gives the
 * Do slot back. Every other seat keeps it, having no `rest_until`.
 */
export const DO_DISALLOWED_TOOLS: readonly string[] = ["ScheduleWakeup"];

/** How long a CRITICAL finding waits for the security lead's triage before the platform puts it in the user's Inbox itself (AFK-992). */
export const VULN_CRITICAL_FALLBACK_MS = 4 * 3_600_000;

/** A scanner's severity, as Trivy names it. */
export type VulnerabilitySeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";

/** The severities a new finding wakes the security lead at (AFK-992): HIGH and above. */
export const VULN_WAKE_SEVERITIES: readonly VulnerabilitySeverity[] = ["CRITICAL", "HIGH"];

/**
 * What a source's scan reads, where a clean one could be mistaken for more
 * (AFK-3431): a repo's lockfiles, dev dependencies included, at HIGH and
 * above, since a scanner run over the same lockfile at every severity counts
 * more.
 */
export function vulnScanCovers(source: string): string | null {
  return source.startsWith("repo:") ? "the repo's lockfiles on main, dev dependencies included, HIGH and CRITICAL only" : null;
}

/**
 * The security lead's verdict on a finding: `raised` with the user, `filed`
 * as a todo, or `dismissed` as noise (unreachable, a test-only dependency),
 * with its reason. Untriaged, a CRITICAL reaches the Inbox from the platform.
 */
export const VULN_TRIAGES = ["raised", "filed", "dismissed"] as const;
export type VulnerabilityTriage = (typeof VULN_TRIAGES)[number];

/** One finding as a scan reads it, before it is stored. */
export interface VulnerabilityReading {
  /** The advisory: a CVE, a GHSA, an OSV id. */
  advisory: string;
  package: string;
  installedVersion: string;
  fixedVersion?: string | null;
  severity: VulnerabilitySeverity;
  /** Where in the source: a lockfile's path, an image's layer or OS. */
  target?: string | null;
}

/**
 * One stored finding (AFK-992), per product and source: `repo:<name>` for a
 * repo's lockfiles on main, `image:<target>/<name>` for a delivered image,
 * `platform:<part>` for one of afk's own parts. Resolved once a scan of its
 * source no longer reads it.
 */
export interface VulnerabilityFinding extends Required<VulnerabilityReading> {
  id: number;
  productId: string;
  source: string;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  /** When it woke the security lead; null until a wake took it. */
  wokenAt: string | null;
  triage: VulnerabilityTriage | null;
  triageNote: string | null;
  triagedAt: string | null;
}

/** How many open findings the Security lead's page lists before it says how many more (AFK-3567). */
export const VULNERABILITIES_SHOWN = 8;

/** An open finding as the Security lead's page draws it (AFK-3567). */
export type VulnerabilityCardFinding = Pick<VulnerabilityFinding, "id" | "severity" | "package" | "installedVersion" | "advisory" | "source" | "triage">;

/**
 * The words a scan's error holds where the registry held no such image, so
 * nothing was scanned (AFK-14343): such a source is gone rather than failed,
 * which no try an hour on would change, so only the daily run scans it
 * again (AFK-14347).
 */
export const IMAGE_GONE_ERROR = "the registry holds no such image, so nothing was scanned";

/** Whether a scan's error says its image is gone from the registry (AFK-14347). */
export function isGoneScan(error: string | null): boolean {
  return error !== null && error.includes(IMAGE_GONE_ERROR);
}

/**
 * A product's scans as the Security lead's page draws them (AFK-3567): at
 * most `VULNERABILITIES_SHOWN` sources named, the failed first and then
 * those whose image is gone (AFK-14347), each counted apart.
 */
export interface VulnerabilityScanSummary {
  sources: number;
  /** The newest scan's time; null before any. */
  newest: string | null;
  /** Sources whose last scan failed, leaving out those whose image is gone. */
  failed: number;
  failedSources: string[];
  /** Sources whose last scan found their image gone from the registry (`isGoneScan`). */
  gone: number;
  goneSources: string[];
}

/** What the Security lead's page reads of the vulnerability monitor (AFK-3567), with `?view=card`: how many findings are open, the worst few, and the scans summed up. */
export interface VulnerabilitiesCardView {
  open: number;
  findings: VulnerabilityCardFinding[];
  scans: VulnerabilityScanSummary;
}

/** How one source's last scan went. */
export interface VulnerabilityScan {
  productId: string;
  source: string;
  scannedAt: string;
  /** The full run that last read the source (AFK-6466): null where a release before it scanned. */
  runAt: string | null;
  ok: boolean;
  error: string | null;
  findings: number;
}

/** What the transcript review samples outside explorations until the user sets it (AFK-1003): 10%, as AFK-870 chose. */
export const TRANSCRIPT_SAMPLE_PCT_DEFAULT = 10;

/** How often the transcript review picks (AFK-1003): daily. */
export const TRANSCRIPT_PICK_EVERY_MS = 24 * 3_600_000;

/** Why a stretch of a session's transcript was or wasn't put to the security lead: every exploration, the rest by the sample. */
export const TRANSCRIPT_PICK_REASONS = ["exploration", "sampled", "skipped"] as const;
export type TranscriptPickReason = (typeof TRANSCRIPT_PICK_REASONS)[number];

/** What the security lead looks for in a transcript (AFK-1003). */
export const TRANSCRIPT_FINDING_KINDS = ["credential", "egress", "injection", "other"] as const;
export type TranscriptFindingKind = (typeof TRANSCRIPT_FINDING_KINDS)[number];

export const TRANSCRIPT_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type TranscriptSeverity = (typeof TRANSCRIPT_SEVERITIES)[number];

/** One thing the security lead found in a picked stretch, and the todo it filed. */
export interface TranscriptFinding {
  kind: TranscriptFindingKind;
  severity: TranscriptSeverity;
  summary: string;
  /** The todo it was filed as. */
  todo: string;
}

/**
 * One stretch of one session's transcript the daily pick considered
 * (AFK-1003): the events `fromSeq` to `toSeq` that arrived since the
 * session's last pick. A skipped one is kept too, so what was and wasn't
 * reviewed is on record and each stretch is considered once.
 */
export interface TranscriptPick {
  id: number;
  /** The product whose Security lead it was put to; null on a client-level stretch recorded unread because no lead is on in its client (AFK-1456). */
  productId: string | null;
  /** The client, where the session is a client-level one, which belongs to no product (AFK-1456). */
  clientId: string | null;
  sessionId: string;
  job: SessionJob;
  /** The session's title, and its todo's ref or its own, as the pick read them. */
  title: string;
  ref: string | null;
  fromSeq: number;
  toSeq: number;
  events: number;
  reason: TranscriptPickReason;
  pickedAt: string;
  /** When a wake handed it to the security lead, and which session that was. */
  wokenAt: string | null;
  reviewSessionId: string | null;
  reviewedAt: string | null;
  verdict: "clean" | "finding" | null;
  findings: TranscriptFinding[];
  note: string | null;
}

/** A product's transcript review settings and where it stands (AFK-1003). */
export interface TranscriptReviewState {
  productId: string;
  /** The share of non-exploration stretches put to the role, 0–100. */
  samplePct: number;
  /** When the review first ran here; nothing before it is picked. */
  sinceAt: string;
  lastPickAt: string | null;
}

/** The review's tally per job: what was considered, picked, reviewed, and how many reviews found something. */
export interface TranscriptReviewTally {
  job: SessionJob;
  /** Its client's client-level sessions, counted apart from the product's own (AFK-1456). */
  client: boolean;
  considered: number;
  picked: number;
  reviewed: number;
  withFindings: number;
}

/** The ops manager's assembly ask-check wake's label (AFK-525) — its session's dated title via `wakeTitle`; the wake itself is in `wakes.ts`. */
export const ASK_CHECK_WAKE_LABEL = "Ask checks";

/** The ops manager's steps wake's label (AFK-684) — its session's dated title via `wakeTitle`; the wake itself is in `wakes.ts`. */
export const ASK_STEPS_WAKE_LABEL = "Asks as steps";

/** The ops manager's one-off recheck of its No machine access asks' label (AFK-7278) — its session's dated title via `wakeTitle`; the wake itself is in `wakes.ts`. */
export const NOT_INVITED_RECHECK_WAKE_LABEL = "Rechecking No machine access asks";

/** The ops manager's readiness-check wake's label (AFK-527) — its session's dated title via `wakeTitle`; the wake itself is in `wakes.ts`. */
export const READINESS_CHECK_WAKE_LABEL = "Readiness check";

/** The title of the product manager's wake to finish what an exploration filed or changed (AFK-10210). */
export const EXPLORATION_HANDED_ON_LABEL = "Exploration work handed on";

/**
 * One of a todo's landings as Activity's pane lists it among the todo's
 * sessions (AFK-10697): only what its row says, read off the latest page of
 * the todo's sessions.
 */
export interface LandingPick {
  id: string;
  repoName: string;
  state: LandingState;
  landedSha: string | null;
  createdAt: string;
  endedAt: string | null;
}

/** The answered-amendments wake's label (AFK-526) — its session's dated title via `wakeTitle`; the wake itself is in `wakes.ts`. */
export const AMENDMENTS_ANSWERED_LABEL = "Policy amendments answered";

export interface HarnessSession {
  id: string;
  /** Polymorphic attachment: what kind of thing the session is on… */
  altitude: SessionAltitude;
  /** …and that thing's id. */
  attachId: string;
  /**
   * An exploration's ref — `AFK-174` — minted at birth for every product and
   * client session, codebase passes included, from the same counter and
   * prefix its todos take (AFK-174). A ref names a piece of intent: a todo, or
   * the exploration that drew one. Null on a todo session, which is spoken of
   * by its todo's ref, and on an exploration born before refs until it is next
   * revived, which mints it one (AFK-177) — never backfilled, so one nobody
   * opens again reads by its title wherever a ref would go.
   */
  ref: string | null;
  title: string;
  status: SessionStatus;
  /**
   * Why it stopped, once the classifier has said (AFK-266). Live-only, like
   * the `status` above it: `withLiveStatus` writes both off the manager's own
   * object, and a row read straight out of the store carries neither.
   */
  rest?: SessionRest | null;
  /**
   * Its stored cards still waiting for you (AFK-588), which `needsYou` reads
   * beside `rest`. Written by `withLiveStatus` with it, ended sessions
   * included: a stored card outlives the turn that raised it.
   */
  asks?: number;
  /**
   * The person the oldest of those cards naming anyone is for (AFK-13950),
   * whom it waits on in its owner's place; null where they name nobody.
   * Written by `withLiveStatus` with `asks`.
   */
  askee?: Actor | null;
  /**
   * The CLI's own session id, captured from the SDK init message. This is the
   * resume handle: with it a dead session can be revived via
   * `query({ options: { resume } })`. Recorded on every init and backfilled
   * for older rows from their persisted init events; null only for a session
   * that died before the CLI ever booted.
   */
  cliSessionId: string | null;
  /**
   * Which job, at an altitude that has more than one. Only todos do, so this
   * is null everywhere else, and null at the todo altitude reads as "do", the
   * mode every todo session had before there was a second one. A row may name
   * a job the line ran before AFK-154, which is read and never started.
   */
  mode: StoredTodoMode | null;
  /**
   * The rung on Settings every start of this session resolves its model and
   * effort on, a revival included (adr/0006). Read off the row rather than
   * written as itself: a todo session's is Do, the one job a todo has
   * (AFK-661), a product's codebase pass is marked, and every other
   * product or client session is an exploration (AFK-149).
   */
  job: SessionJob;
  createdAt: string;
  /**
   * The person accountable for this session (AFK-1040), or null: unowned
   * until the first person to answer it takes it. Its starter for an
   * exploration; nobody for a pass or a role's own session. A todo's session
   * leaves this null and reads its todo's owner (`ownerOfSession`).
   */
  owner: Actor | null;
  /**
   * What this session's own turns cost, at API list price (AFK-318) — set by
   * the two routes behind the history dropdown and absent everywhere else,
   * like `rest`. Absent is "nothing recorded", which a row draws as no figure.
   * An eval run this session started is not in it: that counts in the todo's
   * headline (`SpendFigure`), so a row is what its turns cost.
   */
  spendUsd?: number;
  /**
   * On a todo's own session list only (AFK-2289): this session is one of the
   * todo's Verify rounds, and this is the round it read. A Verify is a session
   * on the product that names the todo (ADR 0095), so the todo's list adds it
   * beside the Do for Activity's region and its picker.
   */
  verify?: JourneyVerifyRound;
}

/**
 * A live session as the global bell shows it: the session, plus where it is.
 *
 * "Where" is the answer the bell exists to give — a session's own title is the
 * prompt that started it, which says what was asked, never what it was asked
 * *of*.
 *
 * So `where` here names the attachment and nothing more: the link is `href`,
 * spelled once by `hrefForSession` and sent ready to render. A list that
 * joined the session id on itself would be a second place that knows the
 * spelling, and the first altitude whose page carries a query of its own —
 * todo, at `?tab=todos&todo=` — showed what that costs: a hand-written "?"
 * landed inside the todo ref and swallowed the selection whole (TODO-104).
 */
export interface LiveSessionSummary {
  id: string;
  altitude: SessionAltitude;
  status: SessionStatus;
  /** The prompt that started it, clipped. */
  title: string;
  createdAt: string;
  /** The attached thing, for naming it: its ref (containers have none) and title. */
  where: Omit<SessionWhere, "href">;
  /** The link that opens this session on its attachment's page. */
  href: string | null;
  /**
   * Why it stopped, once the classifier has said (AFK-266) — null while it
   * works, and null for the seconds between a turn ending and the verdict
   * landing, which every surface reads as `needs you`.
   */
  rest: SessionRest | null;
  /**
   * Its stored cards still waiting for you (AFK-588): questions it raised in
   * a turn you did not start, drawn as cards rather than holding it. The bell
   * lists a session that has any even where it has ended — a parked Do's.
   */
  asks: number;
  /**
   * Whether the turn it is in, or last ended on, was one the user started
   * (AFK-685): they typed, interrupted, or woke it attended. Waiting on the
   * user in such a turn is a conversation they are in, which Explorations
   * counts; in any other it is an Inbox item. False for an ended session.
   */
  userTurn: boolean;
}

/** One repo's lane over the trailing week, as the architect's lane check read it (AFK-2434). */
export interface LaneReading {
  repo: string;
  /** Clock hours in which at least one landing was asked, and of those, how many asked more than the lane could take in the hour. */
  busyHours: number;
  over: number;
  /** The most landings asked in one hour. */
  peak: number;
  /** The median time a landing held the lane. */
  holdMs: number | null;
  /** The queue's median this week and the week before, where the reading's rise triggered it; null by hand. */
  queue: { nowMs: number; thenMs: number } | null;
  /** Whether the lane is under pressure: a quarter or more of at least 10 busy hours over. */
  pressed: boolean;
}

/** One part's figure, as the architect's proposals carry it (AFK-2434). */
export interface PartReading {
  key: string;
  kind: "repo" | "image" | "chart";
  name: string;
  repo: string;
  dir: string | null;
  /** Recent changes that touched it, and those that also changed something outside it. */
  touching: number;
  crossed: number;
}

/** One pair of parts' figure (AFK-2434). */
export interface PairReading {
  a: string;
  b: string;
  /** Recent changes that touched either, and those that touched both. */
  either: number;
  both: number;
}

/** What the architect's lane check last found on a product (AFK-2434). */
export interface LaneVerdict {
  at: string;
  lane: LaneReading;
  /** How many recent changes it read. */
  changes: number;
  /** Parts of the lane's repo whose boundary fewer than one change in ten crosses: what may split. */
  split: PartReading[];
  /** Under pressure with no such part: the cheaper relief comes first. Never true while the lane isn't under pressure. */
  relief: boolean;
  /** Every part of the lane's repo, with its figure, for the page and the words. */
  parts: PartReading[];
}

/**
 * An exploration: a product- or client-altitude session started from a prompt
 * (AFK-148). Nothing new is stored to make one — it is the session row, plus
 * what it came to.
 *
 * `status` is the live map's, as every session list reads it. Yield is what
 * the store already attributes: the refs of the todos this session filed and,
 * mostly at client altitude, the products it created, and the epics it
 * created, which hold the documents it drew. The transcript is the record for
 * the rest.
 */
export interface Exploration extends HarnessSession {
  /**
   * Where it belongs — the product or client it is attached to (AFK-323).
   * On one product's list this was the page you were on; on the global
   * screen every row has to say it for itself, which is what the band after
   * the ref reads.
   */
  where: ExplorationWhere;
  /** Its stored cards waiting for you (AFK-588) — always written, unlike a bare session row's. */
  asks: number;
  /**
   * What it was first asked, in full, or null where no typed turn was stored.
   * Shown beneath the name once it has named itself (`promptBeneath`).
   */
  prompt: string | null;
  /** When anything last happened on it — its newest event, else its birth. */
  lastActivityAt: string;
  /** Refs of the epics it created, oldest first (AFK-206). */
  epics: string[];
  /** Refs of the todos it filed, oldest first. */
  filed: string[];
  /**
   * The product of each ref in `filed` and `epics` that is not on its own
   * product, every one for a client's (AFK-2033): what a reader's cut
   * (`explorationFor`) decides by, with no read per request.
   */
  elsewhere?: Record<string, string>;
  /** The products it created, oldest first. */
  created: { id: string; name: string }[];
  /** Where it sits on Explorations (AFK-1591): Open, Delivering or Done. */
  place: ExplorationPlace;
  /**
   * Its newest rest's state, whoever started that turn (AFK-1591): what an
   * ended exploration in Open still reads, *needs you* or *stalled*, where
   * `rest` is the live map's and null once it has ended.
   */
  lastRest: RestState | null;
  /**
   * Who has it open now (AFK-1593), in the order they came: `hereNow`, held
   * in memory (AFK-1038). The row draws its owner's dot from it, and the
   * rest as a stack before the owner.
   */
  here: Actor[];
  /**
   * Why it woke, while that turn runs (AFK-1593): a Do's question or loose
   * end, a review of finished work, or a peer's message. Null once a
   * person speaks, or the turn rests.
   */
  wake: ExplorationWake | null;
  /**
   * The last question, loose end or review that woke it, running or not
   * (AFK-1593): Details' *Woken by*. Never a peer's message (Decided 13 of
   * AFK-1503's plan).
   */
  wokenBy: ExplorationWake | null;
  /**
   * The scope its owner is changed at, where its own row was read
   * (`sessionRow`, AFK-1268): a Do's is its todo's product, which its
   * `attachId` cannot say. A listed row leaves it out, and is at its
   * `attachId`.
   */
  scope?: RoleScope;
}

/**
 * The place an exploration belongs to, and the place one can be started in:
 * a product, or a whole client (AFK-323).
 *
 * Not `SessionWhere`, which is the bell's — that one answers "what is this
 * attached to, and what link opens it" for every altitude, and spells the
 * title of a todo or an epic. This one is the two rungs an exploration can
 * sit on, with the id the picker sends back.
 */
export interface ExplorationWhere {
  id: string;
  name: string;
  altitude: "product" | "client";
}

/**
 * What woke an exploration (AFK-1593), read off the event that did:
 * `questions_routed` (a Do's question, or a batch of loose ends), a
 * `work_review`, or a peer's message (`turn_woken` with a sender, or the
 * relay's and revival's events).
 */
export interface ExplorationWake {
  kind: "question" | "loose_end" | "review" | "message";
  /**
   * The ref it names: the asking Do's todo, the epic a review says was
   * delivered, or the sender's own. Null where there is none: a review whose
   * todos sit in no one delivered epic, a peer with no ref.
   */
  ref: string | null;
  /** The sender's name, for a message: what the line says where it has no ref. */
  from?: string;
  /** Where what `ref` or `from` names is (AFK-2033), so a reader who can't see it is told only "a Do"; null where afk can't place it. */
  on?: RoleScope | null;
  at: string;
}

/** The attached thing, named and located: how a session says where it lives. */
export interface SessionWhere {
  ref: string | null;
  title: string;
  href: string | null;
}

/** One Verify round, as the journey's Verified step opens it (AFK-1747). */
export interface JourneyVerifyRound {
  round: number;
  state: VerificationState;
  sessionId: string | null;
  findings: number;
  /** When it ended, or started, or was asked: the time its row shows. */
  at: string;
}

/** The demo wake's label — becomes its session's dated title via `wakeTitle`. */
export const DEMO_LABEL = "Demo";

/**
 * The scheduled kinds whose overhead is priced from their cadence
 * (AFK-1946): each wake's label, which `wakeTitle` begins its session's
 * title with ("UX pass · 25 Oct"). The demo's own passes carry the passes'
 * labels. Read from the wakes' own labels (AFK-1947), so a renamed wake
 * renames its kind rather than moving its cost into the rest.
 */
export const CADENCE_LABELS = [PASS_LABEL.architecture, PASS_LABEL.ux, PASS_LABEL.security, PASS_LABEL.operations, DEMO_LABEL] as const;

export type CadenceLabel = (typeof CADENCE_LABELS)[number];

/**
 * The titles each scheduled kind's sessions carry, as SQL `LIKE` patterns,
 * by the part of one run they are (AFK-1947): a pass is one session,
 * `wakeTitle`'s "UX pass · 25 Oct"; a demo is its preparation and the demo
 * itself, titled by the demo they serve (`preparingDemoTitle`,
 * `startedDemoTitle`), never by `DEMO_LABEL`. A run costs each part's usual
 * cost together. Matched only on a session with a job, so no exploration's
 * own name is taken for one.
 */
export const CADENCE_TITLES: readonly { label: CadenceLabel; part: string; pattern: string }[] = [
  ...Object.values(PASS_LABEL).map((label) => ({ label, part: label, pattern: `${label} · %` })),
  // A pass titled before AFK-2424 renamed it keeps its title, and its cost stays the codebase pass's.
  { label: PASS_LABEL.architecture, part: PASS_LABEL.architecture, pattern: "Architecture pass · %" },
  { label: DEMO_LABEL, part: "preparation", pattern: "Preparing the % demo" },
  { label: DEMO_LABEL, part: "demo", pattern: "The % demo" },
  { label: DEMO_LABEL, part: "demo", pattern: "A demo without a deck" },
];

/**
 * The titles a codebase pass carries, as `CADENCE_TITLES`' `LIKE` patterns
 * (AFK-4571): `wakeTitle`'s "Codebase pass · …" and the pre-AFK-2424
 * "Architecture pass · …". Every pass wake, the schedule's and Run now's,
 * is a fresh session titled so (`wakeRoleNow`).
 */
export const CODEBASE_PASS_TITLES: readonly string[] = CADENCE_TITLES.filter((c) => c.label === PASS_LABEL.architecture && c.pattern.endsWith(" · %")).map((c) => c.pattern);

/**
 * The titles a role's pass carries (AFK-3857), by the role that runs it:
 * `CADENCE_TITLES`' patterns for each pass's label, the pre-AFK-2424
 * "Architecture pass · " among them, as prefixes. Keyed by role, so another
 * role's session titled like a pass (an ops manager's "Codebase pass · …")
 * is no pass of its own (AFK-2878).
 */
const PASS_TITLES: readonly { kind: PassKind; role: RoleJob; prefix: string }[] = PASS_KINDS.flatMap((kind) =>
  CADENCE_TITLES.filter((c) => c.label === PASS_LABEL[kind] && c.pattern.endsWith(" · %")).map((c) => ({ kind, role: PASS_ROLE[kind], prefix: c.pattern.slice(0, -1) })),
);

/**
 * Which pass a session is, by its job and title, or null where it is none
 * (AFK-9568): the one decider of a session's pass kind, which the scratch
 * sweep, `isCodebasePass` and a scheduled pass's wake (`wakeRoleNow`) read.
 */
export function passKindOf(session: { job: SessionJob | null; title: string }): PassKind | null {
  return PASS_TITLES.find((t) => t.role === session.job && session.title.startsWith(t.prefix))?.kind ?? null;
}

/** Whether a session is a role's pass: the tech lead's, the UX manager's, the security lead's or the ops manager's, by its title. */
export function isRolePass(session: { job: SessionJob | null; title: string }): boolean {
  return passKindOf(session) !== null;
}

/**
 * Whether a session is a codebase pass (AFK-4571): the tech lead's, by its
 * title. Its clone walk installs and typechecks a fresh clone, so it is sized
 * and admitted as a Do (`doesDoWork`); the role's other wakes are not.
 */
export function isCodebasePass(session: { job: SessionJob | null; title: string }): boolean {
  return passKindOf(session) === "architecture";
}

/** The kind an exploration's spend on no todo is shown as (AFK-1947): a product or client session with no job. */
export const EXPLORATIONS_KIND = "Explorations";

/** The sitting wake's label — becomes its session's dated title via `wakeTitle`. */
export const SITTING_LABEL = "Sitting";

/** A proposal's wake (AFK-1951): a person answered it, or wrote from its box. Its session's title names the proposal. */
export const PROPOSAL_LABEL = "Proposal";

/**
 * What a session's cell was asked to give it at its last start, where the
 * cell places by Kubernetes (AFK-2625), recorded as a `cell_sized` event
 * with no transcript line, for its details: its requests, its memory limit,
 * and where they came from — its product's recent lives (`learned`, from
 * `lives` of them), its job's default for want of them, a warm pod already
 * made at its pool's size (`warm`), or a move's raised size (`moved`).
 * `learnedBytes` is the memory that gave it before its request was clamped
 * at what its cell can give (AFK-10860), where it was, else what it asks;
 * absent from a record written before. Its transcript draws a clamped one.
 */
export interface CellSized {
  memoryBytes: number;
  learnedBytes?: number;
  cpuMillis: number;
  memoryLimitBytes: number | null;
  lives: number;
  learned: boolean;
  warm: boolean;
  moved: boolean;
  job: SessionJob;
  /** Its product's name, where it is on one. */
  product: string | null;
}

export const CELL_SIZED_EVENT = "cell_sized";

/**
 * How a session's pod came up in its cell at a start (AFK-4344), recorded as
 * a `cell_start` event with no transcript line, so warm starts are counted
 * from the store: `warm` where it claimed a warm pod; `pool`, the warm pool
 * it could claim from, null where it starts cold whatever is ready (a Do, a
 * Verify, a moved session, or a start no person waits on); and `person`,
 * whether a person typed what started it, which the warm plan counts.
 */
export interface CellStart {
  warm: boolean;
  pool: string | null;
  person: boolean;
  cell: string;
}

export const CELL_START_EVENT = "cell_start";

/**
 * Which repos' own instructions a launch handed a session's CLI (AFK-9193),
 * recorded as a `repo_instructions` event with no transcript line: each
 * repo's file, the commit of main it was read at, its length in characters
 * and whether the cap cut it, never the text, so a reading of what a session
 * was told comes from the store.
 */
export const REPO_INSTRUCTIONS_EVENT = "repo_instructions";
