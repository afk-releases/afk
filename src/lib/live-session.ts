import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { sessionAccountHold } from "./account-holds";
import { mapModel } from "./account-token";
import { type AttachmentUpload } from "./attachments";
import { cellOfTodo, pausedRestLine, retellResumedRests } from "./capacity";
import type { CardSlot, PendingCard } from "./card-slot";
import { cliWaker, peerOf, transcriptPath, type CliWaker } from "./cli-transcript";
import type { SessionEvent } from "./domain/chrome-status";
import type { Account } from "./domain/clients";
import type { EffortLevel } from "./domain/effort";
import type { Actor } from "./domain/jobs";
import { isCompactCommand, isLiveStatus, isMidTurn, type HarnessSession, type RestVerdict, type SessionRest, type SessionStatus } from "./domain/sessions";
import { BY_PLATFORM } from "./domain/todos";
import type { GrillView } from "./grill";
import type { LiveSessionFace, LiveSessionInternals, PutOffEnd, RestCompaction, SessionIdentity, StartOutcome, TakeWhy, TurnRecord, WakerFn } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { type RelayPeer } from "./peer-relay";
import { type KnownHow } from "./people-known";
import { PHANTOM_CANCEL_EVENT, phantomCancels } from "./phantom-cancel";
import { REST_COMPACT_BOUNDARY_MS, REST_COMPACT_CAP_MS, restCompacts, type RestCause, type RestCompactEnd, type RestTodo } from "./rest-compaction";
import { type BackgroundTask, type PeerMessage } from "./rest-verdict";
import { CLOSE_GRACE_MS, liveLink, type RunnerLink } from "./runner-link";
import type { Delivered } from "./runner-protocol";
import { clientOfProduct } from "./scope-of";
import { SessionAccount } from "./session-accounts";
import { SessionAsking } from "./session-asking";
import { SessionCards } from "./session-cards";
import { SessionEnding } from "./session-ending";
import { QUEUE_CLOSED, SessionMessages } from "./session-messages";
import { productOfRow } from "./session-rows";
import { defaultQuery, emptyTurn, SessionRunner, type QueryFn } from "./session-runner";
import type { SessionSpec } from "./session-spec";
import { compactAssembler, dischargesFinding, SessionTurnEnds, wokenPayload } from "./session-turn-ends";
import { SessionViewers } from "./session-viewers";
import { assembledAwaitingCompact } from "./store/bound/decks";
import { macJobsOfSession } from "./store/bound/macs";
import { landingRest } from "./landing-pace";
import { aheadOf } from "./environments/room-line";
import { getProduct, getTodo, setTodoRest } from "./store/bound/products";
import { appendRunnerDelivery, appendSessionEvent, getSession, recordSessionStatus, sessionWarmth, setSessionPresence } from "./store/bound/sessions";
import type { MemoryOwner } from "./store/memory";
import type { CardVerdict } from "./stored-card";
import type { RequestCommandCall } from "./session-channels";
import type { AskQuestionsInput } from "./question-types";
import { askeeOf, type AskedOf } from "./owners";
import { TurnPresence } from "./turn-presence";
import { threadPartNow } from "./thread-share";
import { MACS_GIVEN_BACK_EVENT } from "./usage-limit";
import { cellPausedMessage, macsGivenBackNote, phantomCancelMessage, platformCompact, REST_COMPACT_COMMAND, type PlatformText } from "./wakes";

/*
 * A live session's core (AFK-5226, Decided 3 of AFK-5132's plan): its
 * identity, its events and its status, and the concerns it composes, each
 * in a module of its own below this one: its cards, its questions, its
 * messages, its rests and turn ends, its account, its runner, its viewers
 * and its ending. This module is the session's composition root, so it
 * imports them at run time, and they reach it only through
 * `LiveSessionFace` and `LiveSessionInternals`, below them. The manager
 * makes sessions through `session-launcher.ts`'s factory, which it sets.
 */

/** How long to wait before each re-read of a wake the CLI's transcript has not shown yet (AFK-132). */
const WOKEN_REREAD_MS = [500, 2_000];

class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: ((v: IteratorResult<T>) => void)[] = [];
  private closed = false;

  /**
   * Refused once closed (AFK-2018): the consumer stopped reading at the
   * close, so an item pushed after it would be claimed delivered and never
   * read. Throwing is what lets the caller untell it.
   */
  push(item: T) {
    if (this.closed) throw new Error(QUEUE_CLOSED);
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  /** Ahead of everything waiting (AFK-11535): what a session must read before the rest. */
  unshift(item: T) {
    if (this.closed) throw new Error(QUEUE_CLOSED);
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.unshift(item);
  }

  /**
   * The first item waiting made over by `merge`, or what `merge` makes of
   * none pushed where none waits (AFK-13833): a starting session's held
   * messages ride in the first message its CLI takes.
   */
  withFirst(merge: (first: T | undefined) => T) {
    if (this.closed) throw new Error(QUEUE_CLOSED);
    if (this.items.length > 0) this.items[0] = merge(this.items[0]);
    else this.push(merge(undefined));
  }

  /** What waits to be read, oldest first (AFK-10649): what this server still holds for the runner. */
  pending(): readonly T[] {
    return this.items;
  }

  /** Nothing more will be sent: the CLI has been asked to exit. */
  get isClosed(): boolean {
    return this.closed;
  }

  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) {
      w({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((res) => this.waiters.push(res));
      },
    };
  }
}

/**
 * What the platform does about a session — as against SessionSpec, which is
 * what the CLI needs. What is here outlives the spec, which is the whole
 * reason it lives on the constructor.
 */
export interface LiveSessionOptions {
  /** The Claude process adapter. Defaults to the SDK's own `query`. */
  query?: QueryFn;
  /**
   * Which other session's message woke a turn the CLI started for itself
   * (AFK-457). Defaults to reading the CLI's own transcript
   * (`cli-transcript.ts`); a scripted CLI has none, so tests say.
   */
  waker?: WakerFn;
  /**
   * How long a session that asked to finish may outlive the close of its
   * input before its process is taken (AFK-2366). Defaults to
   * `FINISH_GRACE_MS`; tests say less.
   */
  finishGraceMs?: number;
  /** How long a take waits for the stream to end (AFK-2366). Defaults to `TAKE_WAIT_MS`; tests say less. */
  takeWaitMs?: number;
  /** How long a compaction before a rest may run (AFK-5687). Defaults to `REST_COMPACT_CAP_MS`; tests say less. */
  restCompactCapMs?: number;
}

/**
 * How long a finishing session's process may outlive the close of its input
 * (AFK-2366): runner-link's own close grace, so the runner's last memory
 * sync, which goes before its end, still goes first.
 */
export const FINISH_GRACE_MS = CLOSE_GRACE_MS;
/**
 * How long a person's message or Start waits for a lingering process it has
 * taken to go (AFK-2366) before it is refused, with the rest left standing.
 * A runner's close usually ends its stream within seconds.
 */
export const TAKE_WAIT_MS = 15_000;

const readWaker: WakerFn = async (cliSessionId, cwd, began) => {
  // The suite's scripted CLI writes no transcript, and scanning the real
  // `~/.claude/projects` for one on every self-started turn is not a test.
  if (process.env.VITEST) return null;
  const file = transcriptPath(cwd, cliSessionId);
  return file ? cliWaker(file, began) : null;
};

/**
 * How long after a turn ends a Do told of its cell's pause waits for a next
 * turn before it rests (AFK-1188). An object so a test can shorten it.
 */
export const PAUSE_REST = { settleMs: 5_000 };

function identityOf(record: HarnessSession): SessionIdentity {
  return { altitude: record.altitude, attachId: record.attachId, job: record.job, mode: record.mode };
}

/**
 * A model or effort pick on a session whose runner isn't up: between a Start
 * (or a revive) and its spawn resolving, it reads `starting` with nothing to
 * switch (AFK-10827). The model route answers it 409 in these words, which
 * the picker shows.
 */
export class NotRunningYet extends Error {
  constructor() {
    super("The session is still starting: pick again once it's running.");
    this.name = "NotRunningYet";
  }
}

/**
 * Whether a pick failed as {@link NotRunningYet}, read by its name: on a
 * built hub the live map's sessions come from another bundle than a route's,
 * so `instanceof` there is false for the very class (seen on a copy).
 */
export function isNotRunningYet(e: unknown): e is NotRunningYet {
  return e instanceof Error && e.name === "NotRunningYet";
}

export class LiveSession implements LiveSessionFace {
  readonly id: string;
  readonly emitter = new EventEmitter();
  status: SessionStatus = "starting";
  /**
   * When `status` last changed, in this process (AFK-791): since when a
   * session has been idle, or holding a permission card. The Inbox dates a
   * stuck session by it, and waits out its cool-down from it. A runner
   * adopted after a restart starts it afresh, which the Inbox's own record of
   * an item already listed outlasts.
   */
  statusSince = Date.now();
  /**
   * The model this session is running on, as the id the picker knows it by.
   * Set from `start`'s already-resolved argument and moved by `setModel`.
   *
   * The CLI reports its model in the `init` message, but does not send one
   * until it has a turn to run — so a session nobody has spoken to yet has
   * no model in its transcript, and its picker had nothing to name. This is
   * the answer the platform already knows: the argument it spawned the CLI
   * with. Not persisted, because it describes a running process; a detached
   * session's picker is dead either way.
   */
  model: string | null = null;
  /**
   * The model its CLI said it runs, in its first `init` since this server
   * spawned it: what a null {@link model} turned out to be (the CLI's own
   * default). Its research runs a tier below it (AFK-1007).
   */
  runningModel: string | null = null;
  /**
   * How hard this session is trying, or null for the CLI's own default.
   *
   * Beside `model` and for its reasons: set from `start`'s already-resolved
   * argument, moved by `setEffort`, and not persisted, because it describes a
   * running process. It is the *only* answer available — the CLI reports its
   * model in `init` but says nothing there about effort, so unlike the model
   * there is no better source to defer to once a turn has run.
   */
  effort: EffortLevel | null = null;
  /** Its card slot, and the permission, command and proposal cards on it: `session-cards.ts` (AFK-5221). */
  readonly cards: SessionCards = new SessionCards(this, this.internals(), () => this.asking);
  /** Its `ask_questions` queue and where the questions go: `session-asking.ts` (AFK-5221). */
  readonly asking: SessionAsking = new SessionAsking(this, this.internals(), this.cards);
  /** The messages it is sent, a person's, the platform's and a peer's: `session-messages.ts` (AFK-5225). */
  readonly messages: SessionMessages = new SessionMessages(this, this.internals());

  /** What its cards, questions and messages write through (AFK-5221, AFK-5225): kept here, and handed to them. */
  private internals(): LiveSessionInternals<SessionSpec> {
    return {
      spec: () => this.spec,
      emit: (type, payload) => this.emit(type, payload),
      setStatus: (status) => this.setStatus(status),
      presence: () => this.presence,
      turn: () => this.turn,
      restHoldingFinding: () => this.turnEnds.restHoldingFinding(),
      compactQueued: () => this.compactQueued,
      takeMacsGivenBack: () => this.takeMacsGivenBack(),
      runner: () => this.runner,
    };
  }

  /** The card slot (AFK-1109): `session-cards.ts`. */
  get card(): CardSlot {
    return this.cards.card;
  }

  /** The card on the slot, if any: what the gates and the answer route read. */
  get pendingPermission(): PendingCard | null {
    return this.cards.pendingPermission;
  }

  resolvePermission(...args: Parameters<SessionCards["resolvePermission"]>): Promise<boolean> {
    return this.cards.resolvePermission(...args);
  }

  requestCommand(input: RequestCommandCall): Promise<string> {
    return this.cards.requestCommand(input);
  }

  storeCardAway(now?: number): Promise<boolean> {
    return this.cards.storeCardAway(now);
  }

  approveProposal(...args: Parameters<SessionCards["approveProposal"]>): Promise<CardVerdict> {
    return this.cards.approveProposal(...args);
  }

  /** The question queue as the viewers see it — null when there is none. */
  get grillState(): GrillView | null {
    return this.asking.grillState;
  }

  askQuestions(input: AskQuestionsInput): Promise<string> {
    return this.asking.askQuestions(input);
  }

  answerQuestion(...args: Parameters<SessionAsking["answerQuestion"]>): Promise<boolean> {
    return this.asking.answerQuestion(...args);
  }

  declineQuestions(): Promise<boolean> {
    return this.asking.declineQuestions();
  }

  parkStaleRoute(holderId: string, now?: number): Promise<boolean> {
    return this.asking.parkStaleRoute(holderId, now);
  }

  holdOnWindow(holderId: string, window: string): Promise<boolean> {
    return this.asking.holdOnWindow(holderId, window);
  }

  holdRouted(): Promise<boolean> {
    return this.asking.holdRouted();
  }

  unreadBy(origin: LiveSessionFace): boolean {
    return this.asking.unreadBy(origin);
  }

  /** The origin this session's questions are out with, by session id (AFK-178). */
  get routedTo(): string | null {
    return this.asking.routedTo;
  }

  get routedQuestions(): readonly string[] {
    return this.asking.routedQuestions;
  }

  get keptForNextCall(): readonly string[] {
    return this.asking.keptForNextCall;
  }

  answerFromOrigin(...args: Parameters<SessionAsking["answerFromOrigin"]>): ReturnType<SessionAsking["answerFromOrigin"]> {
    return this.asking.answerFromOrigin(...args);
  }

  passOnFromCheck(...args: Parameters<SessionAsking["passOnFromCheck"]>): ReturnType<SessionAsking["passOnFromCheck"]> {
    return this.asking.passOnFromCheck(...args);
  }

  keptFrom(holderId: string): Promise<void> {
    return this.asking.keptFrom(holderId);
  }

  forwardRouted(...args: Parameters<SessionAsking["forwardRouted"]>): Promise<string[]> {
    return this.asking.forwardRouted(...args);
  }

  overrideOriginAnswer(...args: Parameters<SessionAsking["overrideOriginAnswer"]>): Promise<boolean> {
    return this.asking.overrideOriginAnswer(...args);
  }

  /**
   * The Do sessions still asking this one routed questions (AFK-178).
   * Emptied by the user speaking to it: an origin the user is talking to is
   * theirs again. A Do leaves once it moves off Refine or comes to rest.
   *
   * Kept for *every* origin since AFK-265, where it was filled only on a
   * revival a route made. That was right while its one reader was
   * `endIfReleased`, which must put back only what the platform woke — but
   * `routeToOrigin` wrote it through `?.`, so an origin that was live all
   * along recorded nothing and the silence was invisible. The rest verdict
   * needs the other fact, who is still asking, of every origin alike: a
   * session mid-grill has plainly not finished, whoever started it.
   */
  revivedBy = new Set<string>();
  /**
   * The platform woke this session to answer a card, so the platform puts it
   * back (AFK-178, ADR 0022) — what `revivedBy` being non-null used to mean
   * on its own, kept apart from it by AFK-265 so the set can serve both
   * readers. Cleared with the set when the user speaks: an origin the user is
   * talking to is no longer one the platform is holding open.
   */
  wokenByRoute = false;

  /**
   * Set `wokenByRoute`, and say so on the session's events (AFK-673): the
   * flag lives only in this server's memory, and a server that adopts this
   * session's runner after a restart reads it back from there (`routeHoldOf`).
   */
  async wakeForRoute() {
    this.wokenByRoute = true;
    await this.emit("route_woken", {});
  }
  /** When this session last finished a turn and went idle, or 0 (AFK-555): `session-turn-ends.ts`'s (AFK-5223). */
  get lastRestAt(): number {
    return this.turnEnds.lastRestAt;
  }
  /**
   * Whether this server adopted the session's runner after a restart
   * (AFK-4499), or revived it after its runner was lost (AFK-7438): its grill
   * came back empty, so a call it asks again reads back who already holds its
   * questions rather than routing them afresh.
   */
  cameBack = false;
  /**
   * When this server adopted the session's runner after a restart, or null:
   * until its viewers' pages reconnect, `viewing.count` can't yet say who
   * has it on screen, so no end for room takes it sooner than
   * `ADOPTED_VIEWERS_BACK_MS` on (AFK-11533).
   */
  adoptedAt: number | null = null;
  /**
   * When this live session was made: a held question handed to a role's
   * session before it was born, which has not rested since, was never read
   * by this process (`settleHeldTo`, AFK-10014).
   */
  readonly bornAt = Date.now();
  inputQueue = new AsyncQueue<SDKUserMessage>();
  /** Who has it on screen, and whether its addressee is in its turn: `session-viewers.ts` (AFK-5219). */

  get watched(): boolean {
    return this.viewing.watched;
  }
  /** The session asked to finish; the queue closes on this turn's result. */
  finishing = false;
  /**
   * Counting down from the close of a finishing session's input to the take
   * of a process that outlived it (AFK-2366); null while none counts.
   */
  lingerTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly restCompactCapMs: number;
  /**
   * The compaction before a rest (AFK-5687): sent, under way, or ended with
   * its process on the way out. Null where none was sent, and again once a
   * person's message or Start stopped one, so a later rest compacts afresh.
   */
  restCompaction: RestCompaction | null = null;
  /** `turnEnded` is reading what ends or rests it (AFK-5687): an `endAfterTurn` then leaves the input to it. */
  endingTurn = false;
  /** A compaction has ended since its last main-thread assistant message (AFK-5687), so `sessionWarmth` reads a context it no longer holds. */
  compactedSinceSaid = false;
  /** A person's words sent while it compacts, carried to the turn after the compaction's own (AFK-5687). */
  saidWhileCompacting: Pick<TurnRecord, "user" | "starter" | "speaker" | "person"> | null = null;
  /** How long a take waits for the stream to end: `session-ending.ts`. */
  get takeWaitMs(): number {
    return this.ending.takeWaitMs;
  }
  /** The work changed owner since the last turn ended (AFK-1053): the next end checks its account still serves it. */
  ownerMoved = false;
  /** Its cell paused after the current turn (AFK-1188): the cell's name, and it rests once its turns run out. */
  pausing: string | null = null;
  /** A human ended it: `session-ending.ts`. */
  get endedByHand(): boolean {
    return this.ending.endedByHand;
  }
  /** Anything has been said to it — the platform's opening line, or a human. */
  spoken = false;
  /**
   * When a finding wake's words last reached it (AFK-4688): its first prompt,
   * or a wake told to it live. `add_todo` counts this session's ordinary
   * filings from then (`rollUpRefusal`), so a warm role's later wake starts
   * its own count. In memory, so a revive forgets it and lets the filing
   * through, which is the side a refusal should fail to.
   */
  rollUpSince: Date | null = null;
  /** Platform messages sent while `start` has not yet queued its first prompt; null once it has (AFK-521). */
  heldBehindFirst: SDKUserMessage[] | null = null;
  /**
   * What people typed before the process was spawned (AFK-4513): where the
   * start's account holds it, these are saved for its Do's revive, since the
   * input queue that holds them is never read.
   */
  typedBeforeSpawn: { text: string; files: number; speaker: string | null }[] = [];
  /** Settles `startOutcome`, once: the first call wins. */
  settleStart: (outcome: StartOutcome) => void = () => {};
  /**
   * Whether `start` brought a process up (AFK-548): `up`, or the reason it
   * failed first — its spec or spawn threw, or its CLI died before its first
   * turn — or `ended`, where a human ended it before it was up. Up means the
   * CLI's first `init` for a session spoken to, and the spawn for one that
   * was not. Settled once. Whoever did something on
   * this session's behalf before then — used up a Ready mark, cleared a wait,
   * marked answers told — reads it, through `ifStartFails`, to put that back.
   */
  readonly startOutcome: Promise<StartOutcome> = new Promise((resolve) => {
    this.settleStart = (outcome) => {
      if (this.startSettled) return;
      this.startSettled = true;
      resolve(outcome);
    };
  });
  /** Settles `firstSaid`. */
  settleFirstSaid: () => void = () => {};
  /**
   * Whether `start` is past its first words (AFK-14707): stored, or none to
   * say, or failed before them. A start from a person's prompt answers once
   * this does, so the page's stream opens on a transcript that holds them.
   */
  readonly firstSaid: Promise<void> = new Promise((resolve) => {
    this.settleFirstSaid = resolve;
  });
  /** Whether `startOutcome` has settled: up, or failed. */
  startSettled = false;
  /**
   * A `/compact` is on the input queue and the CLI has not yet started it
   * (AFK-480) — a press mid-turn waits for the turn to end. Not a status: the
   * session is still doing what it was doing, and only the panel says it.
   * Cleared the moment the CLI reports `compacting`, and when the process goes.
   */
  private compactQueued = false;
  /**
   * What the session was doing when the CLI began compacting, which is what
   * it goes back to when the CLI says it has stopped: `running` for an
   * auto-compaction mid-turn, `idle` for a press that waited out the turn —
   * whose own `init` and empty `result` then follow, as any turn's do.
   */
  private compactFrom: SessionStatus | null = null;
  /**
   * The turn just ended on its subscription's usage window (AFK-1230): the
   * reset it waits for and the line it waits on, set by `noteAccountAuth`
   * and taken by the `result` that read it.
   */
  usageLimited: { until: string; line: string } | null = null;
  /**
   * The turn just ended on its cell gateway refusing the session's own token
   * (AFK-4197): set by `noteAccountAuth`, taken as the turn ends, which parks
   * the session, since every call from its pod carries that token.
   */
  tokenRefused = false;
  /** What its Mac leases' give-back on that window owes its next turn (AFK-2072). */
  private macsGivenBack: string | null = null;
  /**
   * The Claude account this process runs on (AFK-428): its pool's pick when
   * it was spawned (AFK-2754). Nothing picks again while it lives; a pick
   * that moves reaches it when it is next revived, or on a hub when its
   * client's slot moves and it is taken (`moveOffOldPicks`).
   */
  account: Account | null = null;
  /** The id of the account this process was spawned on (AFK-2657): null before anything has spawned. */
  get runningAccountId(): string | null {
    return this.account?.id ?? null;
  }
  /**
   * Every background task the CLI has running right now (AFK-267).
   *
   * `system/background_tasks_changed` is a *level*, not a pair of bookends:
   * the SDK's own note says to replace the set with each payload rather than
   * pairing starts against completions, so a message that never arrives
   * cannot wedge a stale entry here forever. It also says the level is
   * per-process — hence the reset when an `init` comes from a new CLI process,
   * without which a revived session inherits the dead one's tasks and the
   * classifier is told a watcher is running that died with the CLI.
   *
   * Only a new process, told by `cliProcess` changing (AFK-1176). The CLI
   * sends `init` at the start of every turn too, and a level sent only on
   * change never re-announces tasks that outlive the turn that started them:
   * resetting on each init blinded every reader below to a Do's running
   * tasks from its second turn on, and parked it with them still working.
   *
   * Persisted in the stream already and read by nothing until now; this is
   * the half of "why did it stop" that is a fact rather than a judgement.
   */
  liveTasks: BackgroundTask[] = [];
  /**
   * What this turn has held, accumulated as it runs and emptied at its end:
   * the words the user opened with, the tool calls it made, and the last
   * thing it said. This is the classifier's whole input, and it is gathered
   * here rather than read back out of `session_events` because the turn that
   * just ended is the one turn the process still has in hand.
   */
  turn: TurnRecord = emptyTurn();
  /**
   * Whether the user is in this turn, and who (AFK-588, AFK-1040): the one
   * writer of that state and of the row's copy of it (AFK-741, AFK-1107).
   */
  readonly presence = new TurnPresence(
    async (p) => {
      await setSessionPresence(this.id, p);
      // The queue on screen names who is in the turn (AFK-13842).
      await this.asking.turnMoved();
    },
    (e) => log.error("session-manager", `could not keep presence for ${this.id}`, e),
  );
  /**
   * The person this session's work waits on (AFK-1040), or null while it is
   * unowned and waits on anyone who steers. Read as the process becomes
   * live and moved by `noteOwner` whenever the owner changes.
   */
  ownerId: string | null = null;
  /** Its rests and turn ends, and the holds its rest arms: `session-turn-ends.ts` (AFK-5223). */
  readonly turnEnds: SessionTurnEnds = new SessionTurnEnds(this);
  /** Its account, and what its turns say about it: `session-accounts.ts` (AFK-5224). */
  readonly accounts: SessionAccount = new SessionAccount(this);
  /** Its process, its runner and its stream: `session-runner.ts` (AFK-5224). */
  readonly runner: SessionRunner;
  /** Its End, its finish and the take of its process: `session-ending.ts` (AFK-5226). */
  readonly ending: SessionEnding;
  readonly viewing: SessionViewers = new SessionViewers(this, this.presence, this.turnEnds.atRest, this.card);
  /** Counts turns begun, so a settle that awaited can tell its turn is over. */
  turnsBegun = 0;
  /** The current turn's main-thread tool calls by id, so a correction can name the call. */
  turnToolNames = new Map<string, string>();
  /** The CLI's session id, off its `init` — the transcript's file name. */
  cliSessionId: string | null = null;
  wakerFn: WakerFn;
  /**
   * What woke the turn now running, where afk sent nothing into it (AFK-132):
   * read once at its `init`, for the transcript's marker and for `wokenBy`.
   */
  woken: { seq: number; turn: number; waker: Promise<CliWaker | null> } | null = null;

  /** Why this session stopped, as a surface reads it: `session-turn-ends.ts`. */
  get rest(): SessionRest | null {
    return this.turnEnds.rest;
  }

  get restVerdict(): RestVerdict | null {
    return this.turnEnds.restVerdict;
  }

  get quietSince(): number | null {
    return this.turnEnds.quietSince;
  }

  constructor(
    id: string,
    specFactory: () => Promise<SessionSpec>,
    options: LiveSessionOptions = {},
  ) {
    this.id = id;
    this.runner = new SessionRunner(
      this,
      { turnEnds: this.turnEnds, cards: this.cards, asking: this.asking, accounts: this.accounts },
      specFactory,
      options.query ?? defaultQuery(),
    );
    this.ending = new SessionEnding(this, this.internals(), this.asking, this.runner, options.finishGraceMs ?? FINISH_GRACE_MS, options.takeWaitMs ?? TAKE_WAIT_MS);
    this.wakerFn = options.waker ?? readWaker;
    this.restCompactCapMs = options.restCompactCapMs ?? REST_COMPACT_CAP_MS;
    this.emitter.setMaxListeners(50);
  }

  // Starting, spawning and accounts (AFK-5224): delegates for callers, tests and queued branches until SM9.
  get spec(): SessionSpec | null {
    return this.runner.spec;
  }

  start(...args: Parameters<SessionRunner["start"]>): Promise<void> {
    return this.runner.start(...args);
  }

  adopt(link: RunnerLink, busy: boolean, asked = false): Promise<void> {
    return this.runner.adopt(link, busy, asked);
  }

  runnerLink(): RunnerLink | null {
    return this.runner.runnerLink();
  }

  failStart(e: unknown): Promise<void> {
    return this.runner.failStart(e);
  }

  accountId(): Promise<string> {
    return this.accounts.accountId();
  }

  restOnUsageWindow(limited: { until: string; line: string }): Promise<boolean> {
    return this.accounts.restOnUsageWindow(limited);
  }

  /** What this session is, once its row has been read or handed over (AFK-726). */
  known: SessionIdentity | null = null;
  private knowing: Promise<SessionIdentity | null> | null = null;
  private productRead: Promise<string | null> | null = null;

  /** Born from `record`: what it is, held for its life (AFK-726). */
  bornAs(record: HarnessSession) {
    this.known ??= identityOf(record);
    this.knowing ??= Promise.resolve(this.known);
  }

  /** What this session is, read from its row once at most (AFK-726). */
  identity(): Promise<SessionIdentity | null> {
    if (this.knowing) return this.knowing;
    const read = getSession(this.id).then((row) => {
      if (row) this.bornAs(row);
      return this.known;
    });
    this.knowing = read;
    // A failed read is asked again next time, never kept.
    read.catch(() => {
      if (this.knowing === read) this.knowing = null;
    });
    return read;
  }

  /** Whose memory this session reads and writes (AFK-657), from what it holds (AFK-726). */
  async memoryOwner(): Promise<MemoryOwner | null> {
    const known = await this.identity();
    if (!known) return null;
    if (known.altitude === "client") return { kind: "client", id: known.attachId };
    const productId = await this.productId();
    return productId ? { kind: "product", id: productId } : null;
  }

  /** The product this session is charged to and remembers for, or null above one (AFK-726). */
  productId(): Promise<string | null> {
    if (this.productRead) return this.productRead;
    const read = this.identity().then(async (known) => {
      if (!known) return null;
      return await productOfRow({ ...known, id: this.id } as HarnessSession);
    });
    this.productRead = read;
    read.catch(() => {
      if (this.productRead === read) this.productRead = null;
    });
    return read;
  }

  /** The client this session belongs to, at any altitude, or null (AFK-961). */
  async clientId(): Promise<string | null> {
    const known = await this.identity();
    if (!known) return null;
    if (known.altitude === "client") return known.attachId;
    const productId = await this.productId();
    return productId ? await clientOfProduct(productId) : null;
  }

  /** Whether this session runs in a cell's pod: its runner pulls (adr/0071). */
  inPod(): boolean {
    return liveLink(this.id)?.pull === true;
  }

  /** This session as afk's peer relay sees it (AFK-961), or null where it has no name. */
  async asRelayPeer(): Promise<RelayPeer | null> {
    const name = this.spec?.name;
    if (!name || !isLiveStatus(this.status)) return null;
    return {
      id: this.id,
      name,
      clientId: await this.clientId().catch(() => null),
      pull: this.inPod(),
      busy: isMidTurn(this.status),
    };
  }

  addViewer(personId: string | null = null): () => void {
    return this.viewing.addViewer(personId);
  }

  /**
   * Persist an event and fan it out to any attached SSE streams.
   *
   * Every change to a live session's state passes through here — status, a
   * permission request and its resolution, a grill, a model change, the end
   * — and `appendSessionEvent` is a database write, which is what tells the
   * browser to refetch (AFK-274, ADR 0032). So a board shows a session
   * change within about a second without anything in this file calling the
   * nudge itself. **A session state that stops being written is a state the
   * browser stops hearing about**, and would need `nudge()` by hand, the way
   * `shell-pods/shells.ts` does for its shells. The `sdk` events `pump` emits are
   * the exception (AFK-504): they are written quietly, so a state that only
   * an SDK message changes reaches a board at its next poll, not within the
   * second. Anything a board must see at once is given its own event.
   */
  private emit(type: string, payload: unknown): Promise<SessionEvent> {
    return this.inOrder(() => this.append(type, payload));
  }

  /**
   * An event about this session written from outside it (AFK-726): through
   * its chain, so an open transcript is sent it at once and in seq order. An
   * event written straight to the store reached a viewer only when it next
   * connected, and the live events after it moved the viewer past it.
   */
  record(type: string, payload: unknown): Promise<SessionEvent> {
    return this.emit(type, payload);
  }

  private async append(type: string, payload: unknown): Promise<SessionEvent> {
    const event = await appendSessionEvent(this.id, type, payload);
    this.emitter.emit("event", event);
    return event;
  }

  /**
   * A runner delivery, stored in one statement with its `runner_seq` and fanned
   * out (AFK-726): through this session's chain, so its events reach the
   * emitter in seq order among the session's own. `pump` then takes each
   * message with the event it was stored as, and stores nothing itself.
   */
  storeDelivery(entries: Delivered, tokenHash: string): Promise<{ seq: number; event: SessionEvent }[]> {
    return this.inOrder(async () => {
      const stored = await appendRunnerDelivery(this.id, tokenHash, entries);
      // Timed in place as the post's own part while the thread's shares are read (AFK-13770).
      threadPartNow("fan-out", () => {
        for (const { event } of stored) this.emitter.emit("event", event);
      });
      return stored;
    });
  }

  /**
   * This session's writes, one at a time, in the order they were asked for
   * (AFK-654). `emit` and `setStatus` are called concurrently — from `pump`,
   * a permission resolving, a platform message — and on Postgres's pool two
   * writes started in one order can land in the other: an event fanned out
   * after one with a higher seq is dropped by the stream route and the
   * client, and `sessions.status` can be left holding the status set
   * first. Chained here, the fan-out is in seq order and the last status
   * written is the last one set.
   */
  inOrder<T>(write: () => Promise<T>): Promise<T> {
    const run = this.writes.then(write);
    this.writes = run.catch(() => {});
    return run;
  }

  private writes: Promise<unknown> = Promise.resolve();
  /** The status this session last wrote, or null before its first (AFK-726). */
  private writtenStatus: SessionStatus | null = null;

  async setStatus(status: SessionStatus) {
    // Ended by hand is ended: a turn the process was finishing does not
    // bring it back to life on its way out.
    if (this.endedByHand && status !== "ended") return;
    // A turn beginning (AFK-457): from a rest, or from a process's first
    // turn. Taken before `turnBegan` below forgets the rest it describes.
    // `awaiting_permission` and `retrying` back to `running` are the same
    // turn going on, and are not this.
    const fresh = status === "running" && (this.status === "idle" || this.status === "starting");
    if (fresh) {
      this.turnEnds.turnBegins();
      this.turnsBegun += 1;
      this.turnToolNames.clear();
    }
    if (status !== this.status) this.statusSince = Date.now();
    this.status = status;
    if (status === "idle") this.turnEnds.lastRestAt = Date.now();
    // The row and its event in one statement (AFK-726), and neither where
    // this session last wrote the same status: nothing a board reads moved.
    const write = status !== this.writtenStatus;
    this.writtenStatus = status;
    if (write) {
      await this.inOrder(async () => {
        const event = await recordSessionStatus(this.id, status);
        this.emitter.emit("event", event);
      });
    }
    this.turnEnds.markQuiet();
    // A verdict describes a rest, and a session that is running is not at one
    // (AFK-267). Here rather than at each of the four places a turn can begin
    // — `send`, the CLI's `init`, a permission resolving, a retry giving up —
    // because every one of them arrives through this method, and a verdict
    // left standing into the next turn is one the bell would read as current.
    if (status === "running") this.turnEnds.atRest.turnBegan(fresh);
    if (status === "ended" || status === "error") liveSessions.forgetEnded(this);
    // Forgotten first, so what waited finds no live session and wakes one.
    if (status === "ended" || status === "error") this.turnEnds.flushTurnEnd();
  }

  whenTurnEnds(key: string, fn: () => Promise<unknown>): void {
    this.turnEnds.whenTurnEnds(key, fn);
  }

  holdsWordsForTurnEnd(): boolean {
    return this.turnEnds.holdsWordsForTurnEnd();
  }

  holdIfFinished(): Promise<void> {
    return this.turnEnds.holdIfFinished();
  }

  putsOffForSubagents(off: PutOffEnd): Promise<boolean> {
    return this.turnEnds.keep.putsOff(off);
  }

  endForRoom(roomFor: { ref: string | null; job: string }): Promise<boolean> {
    return this.turnEnds.endForRoom(roomFor);
  }

  mayEndForRoom(): Promise<boolean> {
    return this.turnEnds.mayEndForRoom();
  }

  get asksFirst(): boolean {
    return this.turnEnds.asksFirst;
  }

  /**
   * Its cell is paused (AFK-1188, `capacity.ts`). After the current turn: the
   * Do is told to push its branch, and rests once its turns run out (the
   * next turn-end with no turn after it). Now: its turn is interrupted and
   * it rests where it is. Either way it rests on its todo, due now, with the
   * pause as its line, so the ready sweep holds it while the cell is paused
   * and revives it first at Resume, whose line says the cell has resumed
   * until it does (AFK-14619). Only a Do on a todo that has run rests;
   * anything else is left to finish as it would.
   */
  async restForPause(cellName: string, now: boolean): Promise<void> {
    if (this.finishing || this.endedByHand || this.status === "ended" || this.status === "error") return;
    const row = await getSession(this.id);
    if (!(row?.altitude === "todo" && row.mode === "do" && row.cliSessionId)) return;
    if (now) {
      await this.emit("cell_paused", { cell: cellName, strength: "now" });
      await this.restPaused(cellName, row.attachId);
      await this.interrupt();
      this.endAfterTurn();
      return;
    }
    this.pausing = cellName;
    const ref = (await getTodo(row.attachId))?.ref ?? "your todo";
    await this.sendPlatformMessage(cellPausedMessage(cellName, ref), {
      type: "cell_paused",
      payload: { cell: cellName, strength: "turn" },
    });
  }

  /**
   * Rest this Do's todo for its cell's pause: due now, held by the sweep
   * until Resume. A cell resumed before the Do came to rest has its line
   * say so at once (AFK-14619), as Resume's own would have.
   */
  private async restPaused(cellName: string, todoId: string): Promise<void> {
    await setTodoRest(BY_PLATFORM, todoId, { at: new Date().toISOString(), why: pausedRestLine(cellName), for: "blocked" });
    const cell = await cellOfTodo(todoId);
    if (cell) await retellResumedRests({ id: cell.id, name: cellName });
  }

  /**
   * Rest for the pause if no turn starts within a few seconds of this one's
   * end: a pause message sent mid-turn may be read in that turn or start the
   * next, and only the CLI knows which.
   */
  restOnceIdle() {
    setTimeout(() => {
      void (async () => {
        if (!this.pausing || this.finishing || this.status !== "idle") return;
        const row = await getSession(this.id);
        if (row?.altitude === "todo") await this.restPaused(this.pausing, row.attachId);
        this.pausing = null;
        this.endAfterTurn();
      })().catch((e) => log.error("session-manager", `session ${this.id} could not rest for the pause on its cell`, e));
    }, PAUSE_REST.settleMs).unref?.();
  }

  /**
   * After a change of owner (AFK-1053): a session on a subscription whose
   * new owner isn't its holder finishes its turn and waits. True where it
   * does.
   */
  async waitsAfterOwnerChange(): Promise<boolean> {
    if (!this.ownerMoved) return false;
    this.ownerMoved = false;
    const why = await sessionAccountHold(this.id).catch(() => null);
    if (!why) return false;
    await this.accounts.waitForAccount(why, false);
    return true;
  }

  /**
   * Put something back if this session never comes up (AFK-548): `undo`
   * runs with the reason where its spec or spawn throws or its CLI dies
   * before its first turn, and never where it came up or a human ended it
   * first. Registered after the fact it
   * still runs, so a caller need not know how far `start` has got.
   */
  ifStartFails(undo: (why: string) => void | Promise<void>): void {
    void this.startOutcome.then(async (outcome) => {
      if (outcome.up || !("why" in outcome)) return;
      try {
        await undo(outcome.why);
      } catch (e) {
        log.error("session-manager", `could not put back what ${this.id}'s failed start used up`, e);
      }
    });
  }

  /** Take down what the session left running: `session-ending.ts` (AFK-113). */
  reapProcesses(): Promise<void> {
    return this.ending.reapProcesses();
  }

  /**
   * Give back whatever the session leased on a Mac, for its process ending
   * or its account's usage window holding it (AFK-2072). Its simulator shuts
   * down, kept on its Mac (AFK-611): a rest is not the session ending, the
   * set goes once it cannot come back, and its next `idb` or `simctl` call
   * leases it again (`resumeSimulator`). Its printers and tills go back to
   * whoever waits for them (AFK-644, AFK-645). The printers and tills it
   * held, by name.
   */
  async giveBackMacs(): Promise<{ printers: string[]; tills: string[] }> {
    void import("./simulators").then(({ stopSimulator }) => stopSimulator(this.id)).catch((e) => log.error("session-manager", `could not stop session ${this.id}'s simulator`, e));
    // The Mac service loads with the give-back, not with this module (AFK-2380).
    return import("./mac-service/printers").then(({ stopPrinters }) => stopPrinters(this.id)).catch((e) => {
      log.error("session-manager", `could not give back session ${this.id}'s printers`, e);
      return { printers: [], tills: [] };
    });
  }

  /**
   * The give-back for a session left live on its account's usage window
   * (AFK-2072): on its transcript, and said to it once on its next turn,
   * since a printer or a till is not leased again by itself.
   */
  async giveBackMacsWhileLimited(): Promise<void> {
    // Read from the store: a lease this process never opened, from before a
    // restart, is not in its view until a simulator call hydrates it.
    const jobs = await macJobsOfSession(this.id);
    const simulator = (await import("./simulators")).hasSimulator(this.id) || jobs.some((j) => j.kind === "simulator" && j.state === "leased");
    const { printers, tills } = await this.giveBackMacs();
    if (!simulator && !printers.length && !tills.length) return;
    await this.emit(MACS_GIVEN_BACK_EVENT, { simulator, printers, tills });
    this.macsGivenBack = macsGivenBackNote({ simulator, printers, tills });
  }

  /** What the usage window's give-back owes the next turn, said once. */
  private takeMacsGivenBack(): { type: "text"; text: string }[] {
    const text = this.macsGivenBack;
    this.macsGivenBack = null;
    return text ? [{ type: "text", text }] : [];
  }

  /** The work changed owner (AFK-1040): on the transcript now, told to the agent on its next turn. */
  async noteOwnerChange(payload: Record<string, unknown>): Promise<void> {
    this.ownerMoved = true;
    await this.inOrder(async () => {
      const event = await appendSessionEvent(this.id, "owner_changed", payload);
      this.emitter.emit("event", event);
    });
    // Between turns there's no turn to finish: an idle session waits now,
    // before anyone's next message reaches its process.
    if (this.status === "idle" && !this.finishing) await this.waitsAfterOwnerChange();
  }

  /** A person opened or spoke in this session (AFK-1038): `session-messages.ts`. */
  notePerson(actor: Actor, how: KnownHow): Promise<void> {
    return this.messages.notePerson(actor, how);
  }

  /** Say something to the session, with any files that came with it: `session-messages.ts` (AFK-5225). */
  sendUserMessage(text: string, attachments: AttachmentUpload[] = [], speaker: Actor | null = null, wake = false): Promise<void> {
    return this.messages.sendUserMessage(text, attachments, speaker, wake);
  }

  /** A turn has ended: idle, and what it holds for that end sent (AFK-13833): `session-messages.ts`. */
  idleSendingHeld(): Promise<void> {
    return this.messages.idleSendingHeld();
  }

  /** Send the messages it holds where it is idle (AFK-13833): `session-messages.ts`. */
  sendHeldWhenIdle(): Promise<boolean> {
    return this.messages.sendHeldWhenIdle();
  }

  /** Its held messages into the first message its process takes (AFK-13833): `session-messages.ts`. */
  heldAtSpawn(): Promise<void> {
    return this.messages.heldAtSpawn();
  }

  /**
   * Compact for a deck `finish_assembly` settled (AFK-482), once this
   * session's rest has been judged. The tool is called mid-turn, and a
   * `/compact` queued there runs straight after the sign-off, so its verdict
   * lands while compacting and is dropped. Only while idle — a turn begun
   * meanwhile has a rest of its own to come — and once per deck, which
   * `assembledAwaitingCompact` reads off the `assembly_compacted` event.
   */
  async compactFinishedAssembly() {
    if (this.status !== "idle") return;
    const deck = await assembledAwaitingCompact(this.id);
    if (deck) await compactAssembler(deck);
  }

  /**
   * A `/compact` the platform sends on its own account (AFK-478), as a
   * platform message rather than `user_input`, since nobody typed it. It
   * goes through AFK-480's state like a press does — queued on the pie and
   * working row, a `compacting` status while it runs, a second press
   * refused — and is dropped where one is already queued or running, so
   * the user's compaction and the platform's never stack. False where it
   * was dropped.
   */
  async compactOnPlatform(command: PlatformText, event: { type: string; payload: unknown }): Promise<boolean> {
    if (this.status === "compacting" || this.compactQueued) return false;
    // Queued before the send, with no await between it and the check
    // (AFK-654): two platform callers checking across the send's store
    // round trips would both pass and stack two compactions. Undone where
    // the send throws, so nothing is left queued that was never sent.
    const queued = this.setCompactQueued(true);
    try {
      await this.sendPlatformMessage(isCompactCommand(command) ? platformCompact(command) : command, event);
    } catch (e) {
      await queued;
      await this.setCompactQueued(false);
      throw e;
    }
    await queued;
    return true;
  }

  /**
   * Compact before a long rest (AFK-5687), where the gate says so: a Do with
   * `REST_COMPACT_CONTEXT` or more, its turn ending finishing on a rest that
   * wakes it cold. Sent with `finishing` set and the input still open, so
   * the compaction runs in this process while its cache is warm; `then`
   * runs once it ends, whatever the result, unless a person stopped it.
   * False where nothing was sent, and the caller ends the rest as before.
   */
  async compactBeforeRest(why: RestCause["kind"] | RestCause, then: () => Promise<void>): Promise<boolean> {
    try {
      // Nor where it has compacted since it last said anything (AFK-5687): its
      // context reads as the turn before, and a server that adopted it
      // mid-compaction would compact the summary again.
      if (this.endedByHand || this.restCompaction || this.compactedSinceSaid) return false;
      const record = await this.identity();
      if (record?.job !== "do" || record.altitude !== "todo") return false;
      const cause: RestCause =
        typeof why !== "string" ? why : why === "todo" ? await this.todoRestCause(record.attachId) : { kind: why === "park" ? "other" : why };
      const { contextTokens } = await sessionWarmth(this.id);
      if (!restCompacts(record.job, contextTokens, cause, Date.now())) return false;
      const compaction: RestCompaction = { sentAt: Date.now(), pre: null, post: null, timer: null, ended: false, succeeded: false, bounded: false, then };
      this.restCompaction = compaction;
      let sent = false;
      try {
        sent = await this.compactOnPlatform(REST_COMPACT_COMMAND, { type: "rest_compaction", payload: { contextTokens } });
      } finally {
        if (!sent) this.restCompaction = null;
      }
      if (!sent) return false;
      // The cap: one still running is interrupted, and the rest ends as it would have.
      const timer = setTimeout(() => {
        void this.endRestCompaction("cut").catch((e) => log.error("session-manager", `could not cut session ${this.id}'s compaction`, e));
      }, this.restCompactCapMs);
      timer.unref?.();
      compaction.timer = timer;
      log.info("session-manager", `session ${this.id} compacts before it rests, at ${contextTokens} tokens`);
      return true;
    } catch (e) {
      log.error("session-manager", `could not compact session ${this.id} before its rest`, e);
      return false;
    }
  }

  /**
   * What its todo's rest or wait is to the gate (AFK-5687), with what
   * predicts the length of a wait on its own landing, the queue ahead of it
   * and how fast its repo's queue moves (AFK-13097), or on a held change,
   * whether anything judges it (AFK-7344), or for room, the holders ahead of
   * it in its cell's line (AFK-10635).
   */
  private async todoRestCause(todoId: string): Promise<RestCause> {
    const todo = await getTodo(todoId);
    if (!todo) return { kind: "other" };
    const waitOn = todo.waitOn ?? null;
    const rest: RestTodo = { state: todo.state, restAt: todo.restAt, waitOn, waitMetAt: todo.waitMetAt ?? null };
    if (waitOn?.kind === "landing") {
      Object.assign(rest, await landingRest(waitOn.landingId));
    } else if (waitOn?.kind === "guardrail") {
      rest.unjudged = !(await getProduct(todo.productId))?.rolesOn.includes("security_lead");
    } else if (waitOn?.kind === "room") {
      rest.roomAhead = aheadOf(waitOn.cellId, waitOn.holder, Date.now()).places;
    }
    return { kind: "todo", todo: rest };
  }

  /** Whether a compaction before a rest is under way (AFK-5687): what a person's message or Start stops. */
  get compactingBeforeRest(): boolean {
    return !!this.restCompaction && !this.restCompaction.ended;
  }

  /**
   * A compaction before a rest has ended (AFK-5687): its `rest_compacted`
   * record, then the rest it came before, unless a person stopped it. Cut
   * at the cap, the CLI is interrupted first. Once only.
   */
  async endRestCompaction(how: RestCompactEnd, by: Actor | null = null, rests = how !== "stopped"): Promise<void> {
    const compaction = this.restCompaction;
    if (!compaction || compaction.ended) return;
    compaction.ended = true;
    // The CLI said it succeeded before its process went (AFK-7343): it compacted, without figures.
    if (how === "failed" && compaction.succeeded) how = "compacted";
    if (compaction.timer) clearTimeout(compaction.timer);
    if (how === "cut") {
      try {
        await this.runner.q?.interrupt();
      } catch {
        // Gone already: the rest ends below either way.
      }
    }
    try {
      await this.emit("rest_compacted", {
        how,
        preTokens: compaction.pre,
        postTokens: compaction.post,
        ms: Date.now() - compaction.sentAt,
        ...(by ? { by: { id: by.id, name: by.name } } : {}),
      });
    } finally {
      if (rests) await compaction.then();
    }
  }

  /**
   * A person's message or Start reached a Do compacting before its rest
   * (AFK-5687): their act ends the rest, so the compaction is interrupted,
   * the session is no longer finishing, and their words are heard in this
   * process, as one before a rest's end is heard. Its todo's rest is the
   * caller's to clear, as `resume` clears it.
   */
  async stopRestCompaction(by: Actor | null): Promise<void> {
    if (!this.compactingBeforeRest) return;
    this.finishing = false;
    await this.endRestCompaction("stopped", by);
    this.restCompaction = null;
    try {
      await this.runner.q?.interrupt();
    } catch {
      // Gone: its end is the stream's to say.
    }
  }

  /** Say whether a `/compact` is waiting, to every viewer — deduped, as `grill` is. */
  async setCompactQueued(queued: boolean) {
    if (this.compactQueued === queued) return;
    this.compactQueued = queued;
    await this.emit("compaction_queued", { queued });
  }

  /**
   * The CLI says a compaction before a rest succeeded (AFK-7343). The real
   * CLI sends its `compact_boundary`, with the tokens before and after, just
   * after this, so it ends there; where the boundary came first it ends now,
   * and where none comes within `REST_COMPACT_BOUNDARY_MS` it ends without
   * figures.
   */
  private async restCompactSucceeded(compaction: RestCompaction): Promise<void> {
    compaction.succeeded = true;
    if (compaction.bounded) return this.endRestCompaction("compacted");
    if (compaction.timer) clearTimeout(compaction.timer);
    const timer = setTimeout(() => {
      void this.endRestCompaction("compacted").catch((e) => log.error("session-manager", `could not end session ${this.id}'s compaction`, e));
    }, REST_COMPACT_BOUNDARY_MS);
    timer.unref?.();
    compaction.timer = timer;
  }

  /** The CLI's `compact_boundary`: the tokens before and after, for a compaction before a rest's record (AFK-5687). */
  async noteCompactBoundary(pre: number | null, post: number | null): Promise<void> {
    this.compactedSinceSaid = true;
    this.turn.compacted = true;
    const compaction = this.restCompaction;
    if (!compaction || compaction.ended) return;
    compaction.pre = pre;
    compaction.post = post;
    compaction.bounded = true;
    if (compaction.succeeded) await this.endRestCompaction("compacted");
  }

  /**
   * The CLI's `system/status` (AFK-480): `compacting` while it summarises,
   * repeated every thirty seconds, then `null` once it has finished or given
   * up. `requesting` is the other value and says nothing a status here needs.
   */
  async noteCliStatus(status: string | null, compactResult: string | null = null) {
    if (status === null && compactResult) {
      this.compactedSinceSaid = true;
      this.turn.compacted = true;
    }
    // A compaction before a rest ends on the CLI's word of how it went (AFK-5687).
    if (status === null && compactResult && this.compactingBeforeRest) {
      if (compactResult === "success") await this.restCompactSucceeded(this.restCompaction!);
      else await this.endRestCompaction("failed");
    }
    if (status === "compacting") {
      await this.setCompactQueued(false);
      if (this.status === "compacting") return;
      this.compactFrom = this.status;
      await this.setStatus("compacting");
      return;
    }
    if (this.status !== "compacting") return;
    const back = this.compactFrom === "idle" ? "idle" : "running";
    this.compactFrom = null;
    await this.setStatus(back);
  }

  /**
   * Write onto this session's own transcript that it has taken a loose end
   * over (AFK-296) — adr/0035's second move, recorded where the session that
   * now owns the finding can be asked about it.
   *
   * On the origin rather than on the Do that asked, although the Do's
   * `origin_answered` already says the same thing. `guardHoldingFinding` runs
   * at every turn-end of this session, and from here the Do's record is
   * reachable only by walking every todo this session ever filed and reading
   * each of their sessions' events. One indexed read against one that grows
   * with an exploration's whole yield.
   *
   * A filing earlier in this same turn settles it too (AFK-7768): a taker
   * whose why names the todo it filed files first and answers second, and
   * `recordTurn` only reads a filing made while a finding is held. As loose
   * as that rule: the tool's name, never which finding the call was about.
   */
  async noteFindingTaken(todo: string, questions: string[]) {
    await this.emit("finding_taken", { todo, questions });
    const filed = this.turn.tools.find((t) => dischargesFinding(t.name));
    if (filed) await this.emit("finding_discharged", { tool: filed.name, before: true });
  }

  /**
   * Write the platform's join line onto this session's transcript (AFK-448):
   * the user has stepped into the preparation it is assembling, so a
   * question back to them fails nothing. A line for the user and never a
   * message to the model — the user's own words already tell it someone is
   * there, and queuing anything behind an interrupt would restart the turn
   * they just stopped.
   */
  async noteDemoJoined(deckId: string) {
    await this.emit("demo_joined", { deck: deckId });
  }

  /**
   * Start demo, on the transcript and nowhere else (AFK-521): the user opened
   * the sitting, and the model is sent nothing — it hears of the sitting with
   * the user's first input. `pressedBy` where Proof session opened it (AFK-9887).
   */
  async noteSittingOpened(deckId: string, pressedBy: string | null = null) {
    await this.emit("sitting_opened", { deck: deckId, ...(pressedBy ? { pressedBy } : {}) });
  }

  /** A peer's `SendMessage` afk's relay carried here (AFK-961): `session-messages.ts`. */
  receiveProofSessionMessage(text: string, pressedBy: string, first = false): Promise<void> {
    return this.messages.receiveProofSessionMessage(text, pressedBy, first);
  }

  receivePeerMessage(from: string, text: string): Promise<void> {
    return this.messages.receivePeerMessage(from, text);
  }

  /** Say something to the session on the platform's behalf (AFK-178): `session-messages.ts`. */
  sendPlatformMessage(text: PlatformText, event: { type: string; payload: unknown }, peer?: PeerMessage, toldIn?: string | null): Promise<void> {
    return this.messages.sendPlatformMessage(text, event, peer, toldIn);
  }

  /** Say something ahead of everything waiting (AFK-11535): `session-messages.ts`. */
  sendOpeningMessage(text: PlatformText, event: { type: string; payload: unknown }): Promise<void> {
    return this.messages.sendOpeningMessage(text, event);
  }

  mintToldIn(): string | null {
    return this.runnerLink()?.takes ? randomUUID() : null;
  }

  /**
   * Claude Code cancelled a call on its own and told the session the user
   * declined it (AFK-1497, `phantom-cancel.ts`): tell it straight away that
   * nobody did, so the correction is queued while the CLI is still between
   * that result and its next request, and at worst starts the next turn —
   * which drops the false premise's verdict and ask nudge before either
   * reaches the user. Not in a turn afk interrupted, nor once the session is
   * ending by hand.
   */
  async correctPhantomCancels(message: SDKMessage & { type: "user" }) {
    const ids = phantomCancels(message);
    if (ids.length === 0 || this.ending.interruptedTurn === this.turnsBegun) return;
    if (this.endedByHand || this.status === "ended" || this.status === "error") return;
    const tools = ids.map((id) => this.turnToolNames.get(id) ?? null);
    const stamp = (message as { timestamp?: unknown }).timestamp;
    const at = typeof stamp === "string" && !Number.isNaN(Date.parse(stamp)) ? new Date(stamp) : new Date();
    const named = [...new Set(tools.filter((t): t is string => t !== null))];
    await this.sendPlatformMessage(phantomCancelMessage(named.length > 0 ? named.join("`, `") : null, at), {
      type: PHANTOM_CANCEL_EVENT,
      payload: { tools, toolUseIds: ids, turn: this.turnsBegun, at: at.toISOString() },
    });
  }

  /**
   * Who started the turn now running, where afk sent nothing into it: the
   * session whose message woke the CLI, read from its transcript as
   * `settleTurn` reads it, or null — afk started it, nothing is running, or
   * the CLI woke for its own work (AFK-861). History asks as a stuck item
   * leaves, while that turn's rest, which would name the sender, is still
   * to come.
   */
  async wokenBy(): Promise<string | null> {
    if (this.status !== "idle" && this.turn.starter?.peer) return this.turn.starter.peer.from;
    const cli = this.cliSessionId;
    const cwd = this.spec?.cwd;
    if (this.status === "idle" || this.turn.starter || !cli || !cwd) return null;
    const woken = this.woken?.seq === this.turnsBegun ? this.woken.waker : this.wakerFn(cli, cwd, this.turnEnds.turnBegan).catch(() => null);
    return peerOf(await woken)?.from ?? null;
  }

  /**
   * Head the turn the CLI just started for itself with what woke it
   * (AFK-132): another session's message, a background task landing, or
   * the session waking itself. `turn` is the seq of its `init`, which the
   * transcript places the marker after however late the reading lands.
   */
  markWoken(turn: number) {
    const cli = this.cliSessionId;
    const cwd = this.spec?.cwd;
    const began = this.turnEnds.turnBegan;
    const read = () => (cli && cwd ? this.wakerFn(cli, cwd, began).catch(() => null) : Promise.resolve(null));
    // The CLI writes its transcript a beat behind the wake: on the tier, a
    // task's enqueue 50ms before `init` was not yet on disk when it came. So
    // nothing found is read again before it is written as waking itself.
    const waker = (async () => {
      let found = await read();
      for (const ms of WOKEN_REREAD_MS) {
        if (found || !cli || !cwd) break;
        await new Promise((r) => setTimeout(r, ms));
        found = await read();
      }
      return found;
    })();
    this.woken = { seq: this.turnsBegun, turn, waker };
    void waker.then((w) => this.emit("turn_woken", wokenPayload(turn, w)));
  }

  /**
   * The user answered a stored card on this session's own page, and it is
   * being delivered now (AFK-886): their act in this session, covering the
   * turn it starts as a typed message does — two turn-ends where it arrives
   * in a turn already running. Called before the answer is sent, so the
   * status still says whether a turn is running.
   */
  answeredHere(personId: string | null = null) {
    this.presence.answeredHere(this.status === "running" || this.status === "awaiting_permission", personId);
  }

  markUserPresent(personId: string | null = null) {
    this.viewing.markUserPresent(personId);
  }

  get userPresent(): boolean {
    return this.viewing.userPresent;
  }

  get addresseePresent(): boolean {
    return this.viewing.addresseePresent;
  }

  get addresseeWatching(): boolean {
    return this.viewing.addresseeWatching;
  }

  /**
   * Whom the question on screen asks, for a press by this person
   * (AFK-13842): the person it names, and whether the presser is in the turn.
   * A press by no person is in no turn.
   */
  askedOf(person: Actor | null): AskedOf {
    const view = this.asking.grillState;
    const to = view ? askeeOf([view.current, ...view.upcoming]) : null;
    return { to, live: true, inTurn: !!person && this.presence.inTurn(person.id) };
  }

  askeePresent(askeeId: string | null): boolean {
    return this.viewing.askeePresent(askeeId);
  }

  askeeWatching(askeeId: string | null): boolean {
    return this.viewing.askeeWatching(askeeId);
  }

  /**
   * Whether the turn this session is in, or last ended on, was the user's
   * (AFK-685): the one running, or the one it came to rest after.
   */
  get userTurn(): boolean {
    return this.presence.userTurn(this.status);
  }

  interrupt(): Promise<void> {
    return this.ending.interrupt();
  }

  takeScreenControl(): Promise<boolean> {
    return this.viewing.takeScreenControl();
  }

  handScreenBack(): Promise<boolean> {
    return this.viewing.handScreenBack();
  }

  /**
   * Set a click op driver's withhold mark on its runner, or clear it
   * (AFK-10221): true once the runner says so; false where no runner holds
   * its CLI, or the runner couldn't, as one from before the mark.
   */
  async withholdBrowser(on: boolean): Promise<boolean> {
    const q = this.runner.q as { withholdBrowser?: (on: boolean) => Promise<void> } | null;
    if (!q?.withholdBrowser) return false;
    try {
      await q.withholdBrowser(on);
      return true;
    } catch (e) {
      log.warn("live-session", `the runner of ${this.id} didn't ${on ? "set" : "clear"} the withhold mark on its browser: ${(e as Error).message}`);
      return false;
    }
  }

  async supportedModels() {
    return (await this.runner.q?.supportedModels()) ?? [];
  }

  /**
   * Switch the model this conversation is running on, and nothing else. It
   * writes no setting: the defaults in Settings are deliberate, and a switch
   * made to get one turn unstuck used to become what the next fortnight of
   * work ran on (AFK-118). It survives until this process dies and no longer
   * — a revived session resolves the chain again (adr/0006).
   */
  async setModel(model: string) {
    if (!this.runner.q) throw new NotRunningYet();
    await this.runner.q.setModel(this.account ? mapModel(this.account, model) : model);
    this.model = model;
    // Persisted so every attached viewer (and later replays) sees the switch.
    await this.emit("model_changed", { model });
  }

  /**
   * Turn the effort dial on this conversation, and nothing else — `setModel`'s
   * twin in every respect, including writing no setting (AFK-116).
   *
   * `applyFlagSettings` merges into the CLI's session-scoped flag layer, which
   * is the layer `max` is only ever allowed in; null clears afk's entry from
   * it and hands the decision back to the CLI. The dial is not re-derived
   * against the new model on a `setModel` — the CLI downgrades an effort the
   * model cannot take, and re-deriving here would silently undo a choice a
   * human made.
   */
  async setEffort(effort: EffortLevel | null) {
    if (!this.runner.q) throw new NotRunningYet();
    await this.runner.q.applyFlagSettings({ effortLevel: effort });
    this.effort = effort;
    await this.emit("effort_changed", { effort });
  }

  // Ending it (AFK-5226): `session-ending.ts`, and the face's members here.
  end(): void {
    this.ending.end();
  }

  /** Ended by a human, the End control (AFK-1036, AFK-1062): `session-ending.ts`. */
  endByHand(opts: { replacing?: boolean; by?: Actor | null; killSwitch?: boolean; byMachine?: boolean } = {}): Promise<void> {
    return this.ending.endByHand(opts);
  }

  /** Finish after the turn that asked, how a session ends itself: `session-ending.ts`. */
  endAfterTurn(): void {
    this.ending.endAfterTurn();
  }

  /** Close the input of a session on its way out (AFK-2366): `session-ending.ts`. */
  closeInputToFinish(): void {
    this.ending.closeInputToFinish();
  }

  /** On its way out (AFK-2366): `session-ending.ts`. */
  get leaving(): boolean {
    return this.ending.leaving;
  }

  /** Take the process of a session that is `leaving` (AFK-2366, AFK-2657): `session-ending.ts`. */
  takeProcess(why: TakeWhy, waitMs?: number): Promise<boolean> {
    return this.ending.takeProcess(why, waitMs);
  }

  /** Its todo was closed by someone else (AFK-804): `session-ending.ts`. */
  endForClose(close: { ref: string; outcome: string | null; closedBy: string | null; closer: string }): Promise<void> {
    return this.ending.endForClose(close);
  }
}
