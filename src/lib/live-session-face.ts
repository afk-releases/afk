import type { PassedOn } from "./route-policy";
import type { EventEmitter } from "node:events";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionEvent } from "./domain/chrome-status";
import type { Account } from "./domain/clients";
import type { EffortLevel } from "./domain/effort";
import type { Actor, SessionJob } from "./domain/jobs";
import type { HarnessSession, RestVerdict, RoleWakeResult, SessionRest, SessionStatus } from "./domain/sessions";
import type { AttachmentUpload } from "./attachments";
import type { CardSlot, PendingCard } from "./card-slot";
import type { MemoryOwner } from "./store/memory";
import type { GrillView, Origin } from "./grill";
import type { KnownHow } from "./people-known";
import type { PlatformText } from "./platform-text";
import type { RelayPeer } from "./peer-relay";
import type { BackgroundTask, PeerMessage } from "./rest-verdict";
import type { CliWaker } from "./cli-transcript";
import type { RestCause, RestCompactEnd } from "./rest-compaction";
import type { TurnPresence } from "./turn-presence";
import type { Delivered } from "./runner-protocol";
import type { AskQuestionsInput, OriginAnswerItem } from "./question-types";
import type { DeliveryCard, PolicyProposal, RequestCommandCall, ToolCard } from "./session-channels";
import type { UpstreamCard } from "./upstream/card";
import type { CardVerdict, CardWait } from "./stored-card";

/**
 * What a live session is (AFK-726): its row's altitude, attachment, job and
 * mode, none of which a session's life changes. Held from birth, so the
 * paths that ask per message, per tool call or per sweep tick — the caps,
 * role wakes, memory and spend — ask the live session rather than the store.
 */
export interface SessionIdentity {
  altitude: HarnessSession["altitude"];
  attachId: string;
  job: SessionJob;
  mode: HarnessSession["mode"];
}

/**
 * What a session keeps to itself that the modules it composes write through
 * (AFK-5221, AFK-5225): its spec, its events, its status, its turn's presence
 * and record, whether it holds a finding it took over, and, for its messages,
 * a compaction queued, the Macs given back that its next message owes, and
 * its runner's retry and wait. Declared once, beside the face, so no module
 * keeps a copy of its own; `Spec` is the session's spec, which
 * `session-spec.ts` declares above this module.
 */
export interface LiveSessionInternals<Spec = unknown> {
  spec(): Spec | null;
  emit(type: string, payload: unknown): Promise<SessionEvent>;
  setStatus(status: SessionStatus): Promise<void>;
  presence(): Pick<TurnPresence, "stepAway" | "save" | "answeredLive" | "turnPeople">;
  turn(): { storedCard: boolean };
  restHoldingFinding(): Promise<boolean>;
  compactQueued(): boolean;
  takeMacsGivenBack(): { type: "text"; text: string }[];
  runner(): { cancelApiRetry(): void; apiRetries: number; personWaits: boolean; readonly q: unknown };
}

/**
 * A live session as the modules split out of `session-manager.ts` call it
 * (AFK-5218, Decided 3 of AFK-5132's plan): declared once, below every
 * concern, so none of them imports `LiveSession` back from the manager,
 * which would put it in a cycle. It holds only what those modules call, and
 * each later part of the plan adds what its own module calls. `LiveSession`
 * implements it, so the two cannot drift.
 */
export interface LiveSessionFace {
  // What the live map and its readers ask of it (AFK-5219).
  readonly id: string;
  readonly emitter: EventEmitter;
  status: SessionStatus;
  statusSince: number;
  readonly rest: SessionRest | null;
  wokenByRoute: boolean;
  readonly userTurn: boolean;
  readonly asksFirst: boolean;
  known: SessionIdentity | null;
  ownerId: string | null;
  model: string | null;
  effort: EffortLevel | null;
  runningModel: string | null;
  readonly quietSince: number | null;
  readonly leaving: boolean;
  readonly pendingPermission: PendingCard | null;
  readonly grillState: GrillView | null;
  identity(): Promise<SessionIdentity | null>;
  memoryOwner(): Promise<MemoryOwner | null>;
  wokenBy(): Promise<string | null>;
  record(type: string, payload: unknown): Promise<SessionEvent>;
  storeDelivery(entries: Delivered, tokenHash: string): Promise<{ seq: number; event: SessionEvent }[]>;
  sendUserMessage(text: string, attachments?: AttachmentUpload[], speaker?: Actor | null, wake?: boolean): Promise<void>;
  /** A turn has ended: idle, and its held messages sent where it can take words (AFK-13833). */
  idleSendingHeld(): Promise<void>;
  /** Send its held messages where it is idle; whether it sent any (AFK-13833). */
  sendHeldWhenIdle(): Promise<boolean>;
  /** Its held messages into the first message its process takes (AFK-13833). */
  heldAtSpawn(): Promise<void>;
  /** `toldIn` names the message (AFK-10649): what was claimed told in it is heard at its runner's frame. */
  sendPlatformMessage(text: PlatformText, event: { type: string; payload: unknown }, peer?: PeerMessage, toldIn?: string | null): Promise<void>;
  sendOpeningMessage(text: PlatformText, event: { type: string; payload: unknown }): Promise<void>;
  /**
   * A uuid for a message that tells this session something (AFK-10649),
   * minted before the claim, where its runner frames what its engine takes;
   * null where it doesn't, or has not said so yet, and the tell keeps the
   * time rule.
   */
  mintToldIn(): string | null;
  receivePeerMessage(from: string, text: string): Promise<void>;
  /** Proof session's message on a fixture board (AFK-9601), put in as a peer's, with the pressing session's ref; `first` where it starts the session (AFK-12497). */
  receiveProofSessionMessage(text: string, pressedBy: string, first?: boolean): Promise<void>;
  asRelayPeer(): Promise<RelayPeer | null>;
  notePerson(actor: Actor, how: KnownHow): Promise<void>;
  noteDemoJoined(deckId: string): Promise<void>;
  interrupt(): Promise<void>;
  endByHand(opts?: { replacing?: boolean; by?: Actor | null; killSwitch?: boolean; byMachine?: boolean }): Promise<void>;
  restForPause(cellName: string, now: boolean): Promise<void>;
  supportedModels(): ReturnType<Query["supportedModels"]>;
  setModel(model: string): Promise<void>;
  setEffort(effort: EffortLevel | null): Promise<void>;
  resolvePermission(requestId: string, allow: boolean, message?: string, updatedInput?: Record<string, unknown>, person?: string, pressedBy?: string): Promise<boolean>;
  answerQuestion(question: string, labels: string[], otherText?: string, person?: string, pressedBy?: string): Promise<boolean>;
  declineQuestions(): Promise<boolean>;
  overrideOriginAnswer(question: string, labels: string[], otherText?: string, by?: Actor | null): Promise<boolean>;
  // Viewers and presence (AFK-5219): `session-viewers.ts`.
  readonly watched: boolean;
  readonly userPresent: boolean;
  readonly addresseePresent: boolean;
  readonly addresseeWatching: boolean;
  askeePresent(askeeId: string | null): boolean;
  /** Whom the question on screen asks, as `owners.ts`' `AskedOf` reads it (AFK-13842), written out here so this face reaches no module above it (AFK-5216). */
  askedOf(person: Actor | null): { to: Actor | null; live: boolean; inTurn: boolean };
  askeeWatching(askeeId: string | null): boolean;
  addViewer(personId?: string | null): () => void;
  markUserPresent(personId?: string | null): void;
  takeScreenControl(): Promise<boolean>;
  handScreenBack(): Promise<boolean>;
  withholdBrowser(on: boolean): Promise<boolean>;
  // What AFK-5218's hooks call.
  rollUpSince: Date | null;
  endAfterTurn(): void;
  askQuestions(input: AskQuestionsInput): Promise<string>;
  requestCommand(input: RequestCommandCall): Promise<string>;
  approveProposal(toolName: string, proposal: PolicyProposal | ToolCard | DeliveryCard | UpstreamCard, wait?: CardWait): Promise<CardVerdict>;
  // What role wakes, and whoever they hand a role's live session, call (AFK-5220).
  holdsWordsForTurnEnd(): boolean;
  whenTurnEnds(key: string, fn: () => Promise<unknown>): void;
  ifStartFails(undo: (why: string) => void | Promise<void>): void;
  noteSittingOpened(deckId: string, pressedBy?: string | null): Promise<void>;
  // What the question routes and a reach call on an asker or a holder (AFK-5221).
  revivedBy: Set<string>;
  readonly lastRestAt: number;
  cameBack: boolean;
  adoptedAt: number | null;
  readonly bornAt: number;
  readonly routedTo: string | null;
  readonly routedQuestions: readonly string[];
  /** The questions a role or origin answered whose answers wait for its next `ask_questions` call (AFK-15354). */
  readonly keptForNextCall: readonly string[];
  keptFrom(holderId: string): Promise<void>;
  wakeForRoute(): Promise<void>;
  holdIfFinished(): Promise<void>;
  /** Whether a role's own end is put off while a subagent it launched runs (AFK-15176). */
  putsOffForSubagents(off: PutOffEnd): Promise<boolean>;
  /** End it now, idle, to make room for a Do or a Verify waiting on its cell (AFK-11533); true where it ended. */
  endForRoom(roomFor: { ref: string | null; job: string }): Promise<boolean>;
  /** Whether `endForRoom` would end it now, ending nothing (AFK-14642). */
  mayEndForRoom(): Promise<boolean>;
  holdOnWindow(holderId: string, window: string): Promise<boolean>;
  unreadBy(origin: LiveSessionFace): boolean;
  holdRouted(): Promise<boolean>;
  forwardRouted(why?: string, backstop?: boolean, named?: { question: string; why?: string }[], open?: boolean): Promise<string[]>;
  // What answer delivery and held answers call on a session (AFK-5222).
  readonly startOutcome: Promise<StartOutcome>;
  /** Resolves once `start` has stored its first words, or found none to say, or failed before them (AFK-14707); never rejects. */
  readonly firstSaid: Promise<void>;
  answeredHere(personId?: string | null): void;
  answerFromOrigin(origin: Origin, items: OriginAnswerItem[], onTaken?: (questions: string[]) => void | Promise<void>): Promise<object>;
  noteFindingTaken(todo: string, questions: string[]): Promise<void>;
  /** The go-ahead check passing on what it holds of this Do's (AFK-10942): the questions it passed on. */
  passOnFromCheck(note: PassedOn): Promise<string[]>;
  // What a revive calls on a session (AFK-5223).
  bornAs(record: HarnessSession): void;
  start(firstPrompt?: UserInput, model?: string, effort?: EffortLevel | null, resumeFrom?: string): Promise<void>;
  /** Its runner's link, as narrow as a revive reads it (`RunnerLink`). */
  runnerLink(): { readonly died: boolean; readonly takes: boolean; lose(why: string): void } | null;
  readonly takeWaitMs: number;
  takeProcess(why: TakeWhy, waitMs?: number): Promise<boolean>;
  stopRestCompaction(by: Actor | null): Promise<void>;
  // What its rests and turn ends read and write of the session (AFK-5223, `session-turn-ends.ts`).
  readonly spec: { readonly cwd?: string; parkOnSitting?(): Promise<boolean>; parkOnHeld?(): Promise<boolean> } | null;
  readonly presence: TurnPresence;
  readonly viewing: { readonly count: number };
  readonly inputQueue: AsyncIterable<SDKUserMessage> & { readonly isClosed: boolean; push(item: SDKUserMessage): void; unshift(item: SDKUserMessage): void; withFirst(merge: (first: SDKUserMessage | undefined) => SDKUserMessage): void; close(): void; pending(): readonly SDKUserMessage[] };
  readonly restCompaction: RestCompaction | null;
  account: Account | null;
  cliSessionId: string | null;
  readonly wakerFn: WakerFn;
  readonly woken: { seq: number; turn: number; waker: Promise<CliWaker | null> } | null;
  turn: TurnRecord;
  readonly turnToolNames: Map<string, string>;
  readonly turnsBegun: number;
  liveTasks: BackgroundTask[];
  readonly endedByHand: boolean;
  readonly ownerMoved: boolean;
  readonly pausing: string | null;
  finishing: boolean;
  endingTurn: boolean;
  usageLimited: { until: string; line: string } | null;
  tokenRefused: boolean;
  accountId(): Promise<string>;
  productId(): Promise<string | null>;
  /** The client this session belongs to, at any altitude, or null (AFK-961). */
  clientId(): Promise<string | null>;
  inOrder<T>(write: () => Promise<T>): Promise<T>;
  closeInputToFinish(): void;
  compactBeforeRest(why: RestCause["kind"] | RestCause, then: () => Promise<void>): Promise<boolean>;
  compactFinishedAssembly(): Promise<void>;
  compactOnPlatform(command: PlatformText, event: { type: string; payload: unknown }): Promise<boolean>;
  endForClose(close: { ref: string; outcome: string | null; closedBy: string | null; closer: string }): Promise<void>;
  giveBackMacsWhileLimited(): Promise<void>;
  restOnUsageWindow(limited: { until: string; line: string }): Promise<boolean>;
  restOnceIdle(): void;
  waitsAfterOwnerChange(): Promise<boolean>;
  // What a change of owner calls (AFK-1040, `session-events.ts`).
  noteOwnerChange(payload: Record<string, unknown>): Promise<void>;
  // What starting, spawning and accounts read and call (AFK-5224, `session-starts.ts`, `session-accounts.ts`).
  readonly runningAccountId: string | null;
  readonly compactingBeforeRest: boolean;
  adopt(link: AdoptedLink, busy: boolean, asked?: boolean): Promise<void>;
  // What its runner and its account read and write of the session (AFK-5224, `session-runner.ts`, `session-accounts.ts`).
  readonly card: CardSlot;
  readonly restVerdict: RestVerdict | null;
  readonly startSettled: boolean;
  spoken: boolean;
  heldBehindFirst: SDKUserMessage[] | null;
  typedBeforeSpawn: { text: string; files: number; speaker: string | null }[];
  saidWhileCompacting: Pick<TurnRecord, "user" | "starter" | "speaker" | "person"> | null;
  compactedSinceSaid: boolean;
  lingerTimer: ReturnType<typeof setTimeout> | null;
  settleStart(outcome: StartOutcome): void;
  settleFirstSaid(): void;
  setStatus(status: SessionStatus): Promise<void>;
  failStart(e: unknown): Promise<void>;
  inPod(): boolean;
  markWoken(turn: number): void;
  noteCliStatus(status: string | null, compactResult?: string | null): Promise<void>;
  noteCompactBoundary(pre: number | null, post: number | null): Promise<void>;
  correctPhantomCancels(message: SDKMessage & { type: "user" }): Promise<void>;
  setCompactQueued(queued: boolean): Promise<void>;
  endRestCompaction(how: RestCompactEnd, by?: Actor | null, rests?: boolean): Promise<void>;
  reapProcesses(): Promise<void>;
  giveBackMacs(): Promise<{ printers: string[]; tills: string[] }>;
}

/** A compaction before a rest, as its session holds it (AFK-5687): moved here from `session-manager.ts` by AFK-5224. */
export interface RestCompaction {
  sentAt: number;
  pre: number | null;
  post: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  ended: boolean;
  /** The CLI said it succeeded, and it waits for the `compact_boundary` with its tokens (AFK-7343). */
  succeeded: boolean;
  /** The `compact_boundary` has come. */
  bounded: boolean;
  /** What the rest does once the compaction ends: close the input, or afk's park. */
  then: () => Promise<void>;
}

/**
 * A runner's link as an adoption hands it over (AFK-5224): a `RunnerLink`,
 * named only as far as this needs, since `runner-link.ts` reaches this
 * module and a type import of it would close a cycle.
 */
export interface AdoptedLink {
  readonly inputEnded: boolean;
}

/** How a session reads what woke a turn it sent nothing into (AFK-132): moved here from `session-manager.ts` by AFK-5223. */
export type WakerFn = (cliSessionId: string, cwd: string, began: number) => Promise<CliWaker | null>;

/**
 * What one turn held, for the classifier that reads its end (AFK-267).
 *
 * Deliberately the same four things AFK-260's replay extracted from the log,
 * so what the live platform asks and what the harness replays are the same
 * question. `text` is the last thing the session *said*, overwritten by each
 * text block, because a turn that says three things has asked in the last of
 * them.
 */
export interface TurnRecord {
  user: string;
  /**
   * Who typed `user`, as the rest classifier is told on a hub (AFK-1038):
   * "Sam Okafor (Member)". Absent on a Mac, whose classifier input is as
   * it was, and for a turn nobody typed into.
   */
  speaker?: string;
  /**
   * The person who typed into this turn, where one did (AFK-8017): who opened
   * it, or the last to type while it ran. A Do's `end_session({ stop: true })`
   * stops its todo only in their name, so a person who typed in an earlier
   * turn never holds a stop another session asked for.
   */
  person?: Actor;
  tools: { name: string; description: string }[];
  text: string;
  /** The turn called `end_session`. Recorded, never shown to the classifier. */
  endSession: boolean;
  /**
   * The turn called `rest_until` (AFK-407): a deliberate rest on the clock,
   * which the platform revives, not a turn-end to judge — so it is never
   * classified, and never booked as a stall.
   */
  restUntil: boolean;
  /**
   * What afk sent that started this turn (AFK-457), strongest first: the
   * user's own words, a platform message that is the user's act or the
   * session's own work, or traffic between sessions (`ROUTED_EVENTS`). Null
   * when afk sent nothing — the CLI woke itself, for a peer's message or the
   * session's own background work, which `settleTurn` tells apart.
   */
  starter: TurnStarter | null;
  /**
   * The turn stored a card for the user rather than holding on it (AFK-588).
   * That card is the one notification, so the turn's end is carried as
   * waiting, never judged: a verdict would ring beside it, and outlive it.
   */
  storedCard: boolean;
  /**
   * The turn handed a design or a draft over and filed nothing after it
   * (AFK-1590): `handOverStep` over its calls, the last one deciding.
   */
  handedOver: boolean;
  /** The verdict a scripted CLI's `result` declared (AFK-3842), or absent. */
  scripted?: RestVerdict;
  /**
   * A compaction ended within the turn (AFK-9176): its `compact_boundary`,
   * or the CLI's word of a compaction's result. A turn that said nothing and
   * compacted carries the rest it began on, and rests `stalled` on
   * `WORDLESS_LINE` where it began on none (AFK-9269), as the adoption read
   * (`lastTurnSaidNothing`) of the same span of the log does.
   */
  compacted?: boolean;
}

export interface TurnStarter {
  kind: "user" | "platform" | "routed";
  /** The event it was recorded as — `user_input`, `questions_routed`. */
  event: string;
  /** For a routed turn, what it reads as when nothing was standing. */
  line: string;
  /**
   * For a routed turn, that it brought the session back from ended
   * (AFK-1088): a work review's revival. Nothing stood on it then, so with
   * nothing standing it reads `finished` rather than `line`.
   */
  revived?: boolean;
  /**
   * For a peer's message afk's relay put in (AFK-961), who sent it and what
   * it said: the CLI transcript names no sender for a platform message, so
   * the turn is read as the peer's here, as `wakerFn` reads one the CLI's
   * own delivery started.
   */
  peer?: PeerMessage;
}

/** Why a leaving session's process was taken (`takeProcess`): moved here from `session-manager.ts` by AFK-5223. */
export type TakeWhy = "lingered" | "spoken" | "account";

/** How a session's start ended (`LiveSession.startOutcome`): moved here from `session-manager.ts` by AFK-5222. */
export type StartOutcome = { up: true } | { up: false; why: string } | { up: false; ended: true; held?: true };

/**
 * What a human sends: the words, and whatever came attached to them. One
 * shape for the first message of a session and every message after it, so
 * `start` and `resume` are the same call with a different entry point.
 */
export interface UserInput {
  text: string;
  attachments?: AttachmentUpload[];
  /** The person who typed it (AFK-1038), named to the CLI in its speaker block; absent where nobody did. */
  speaker?: Actor | null;
  /**
   * The platform wrote it to wake a role, a pass or a Verify (AFK-1945), or
   * to open a Do (AFK-7380), so its `user_input` is marked `wake` and is
   * never read as typed, nor drawn as a person's; `event`,
   * where the wake has one, is written just before it, as a told session's is.
   */
  wake?: { event?: { type: string; payload: unknown } };
  /**
   * A `driver:` machine started it (AFK-7909), as the person header the
   * proxy set says: a journey replay or a copy's driver, standing for the
   * person its journey names (a proof's steps start as Proof session,
   * `proofSession`, AFK-12497). Its start takes a person's
   * placement (the person class, a warm claim) and nothing else of one: no
   * speaker, no presence, no answer.
   */
  driven?: true;
  /**
   * A proof's steps started it as Proof session (AFK-12497), the ref of the
   * session whose steps pressed: its words go in as Proof session's message,
   * a peer's (`receiveProofSessionMessage`), never as typed, with no speaker,
   * owner or presence.
   */
  proofSession?: string;
}

/** What `tell` came to: told live, held for its turn end, a role woken with the words, a wake refused, or nothing said. */
export type TellResult =
  | { told: LiveSessionFace }
  | { held: LiveSessionFace }
  /** A role woken with the words: its session, or null where the tier recorded the wake instead (`tierWakeQuiet`). */
  | { woke: string | null }
  /** `start-failed`: a wake went out and its session never came up (AFK-2569), heard by `settled` after the `woke` it first heard. */
  | { refused: Extract<RoleWakeResult, { ok: false }>["reason"] | "start-failed" }
  | { dropped: "none live" | "nothing to say" };

/** Which of a role's own ends a live subagent puts off (AFK-15176). */
export type KeptEnd = "route" | "stamp" | "finish";

/**
 * One end put off: which, whether it still holds when the ceiling comes,
 * and the end itself, run then (`SubagentKeep`, AFK-15176).
 */
export interface PutOffEnd {
  end: KeptEnd;
  holds: () => boolean | Promise<boolean>;
  run: () => unknown;
}
