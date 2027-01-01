import { type CliWaker, peerOf } from "./cli-transcript";
import { announceDemo } from "./demo-announce";
import type { ParkedWhy } from "./domain/activity";
import { PEER_MESSAGE_LOST_EVENT } from "./domain/peer-outcomes";
import { type Account } from "./domain/clients";
import type { DemoDeck } from "./domain/demo-deck";
import { PASS_LAST_AT_FIELD, PASS_ROLE, UNJUDGED_LINE, WORDLESS_LINE, type RestVerdict, type SessionRest, type SessionStatus, isLiveStatus, isMidTurn, isRetiredMode, isRoleJob } from "./domain/sessions";
import { isAfkToolCall } from "./guardrails/afk-tool-call";
import { scheduledPassOf } from "./guardrails/scheduled-pass";
import { hereNow } from "./here-now";
import { JOB_PROFILE } from "./job-profiles";
import type { LiveSessionFace, SessionIdentity, TurnRecord } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { ASK_NUDGE_MESSAGE, ceilingToldMessage, closeNudgeMessage, noWakeMessage } from "./preambles";
import { noteAheadAtPark } from "./park-ahead";
import { notifySessionWaiting, sessionWarrant } from "./push";
import { CLOSE_GRACE_MS } from "./runner-link";
import { reachRun } from "./reach-run";
import type { RestCause } from "./rest-compaction";
import { endsForRoom, type HoldEffect, type RestFacts } from "./rest-holds";
import { withStatedEnd } from "./stated-end";
import { SubagentKeep } from "./subagent-keep";
import type { ClassifierCost } from "./domain/spend";
import { type BackgroundTask, PEER_RUBRIC, type PeerMessage, REST_MODEL, REST_RUBRIC, SETTLE_MS as REST_SETTLE_MS, classifyPeerTurn, classifyRest, handOverStep, isAmbient, isHumanWatcher } from "./rest-verdict";
import type { OneTurnFor } from "./one-turn";
import { type FactsNeeded, SessionAtRest } from "./session-at-rest";
import { currentDeckForProduct, listSlidesForDeck, settleAssemblyOnRest } from "./store/bound/decks";
import { openDeferredQuestionsFor, openDeferredQuestionsOfSession } from "./store/bound/deferred-questions";
import { unheardDoMessagesOf } from "./store/bound/do-messages";
import { getProduct, getTodo, setTodoRest, setTodoWait } from "./store/bound/products";
import { BY_PLATFORM } from "./domain/todos";
import { ceilingCopyWait, ceilingReadyRest, COPY_CEILING_WHY } from "./environments/copy-wait";
import { firstPromptBySession, getSession, holdsTakenFinding, lastTurnSaidNothing, listLimitedSessions, markRestRead } from "./store/bound/sessions";
import { recordClassifierSpend } from "./store/bound/spend";
import { QUESTIONS_TOOL } from "./transcript";
import { LIMITED_EVENT } from "./usage-limit";
import { hasUnreadAnswer } from "./unread-answers";
import { roundOfSession } from "./verify-round-of";
import { VERIFY_IDLE_END, VERIFY_IDLE_MS } from "./verify-idle";
import { DRIVER_IDLE_MS } from "./driver-idle";
import { driverRunLive, endIdleDriver } from "./click-op-end";
import { assemblyCompactCommand } from "./wakes";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import path from "node:path";
/**
 * A live session's rests and turn ends (AFK-267, AFK-457, AFK-1107), moved
 * out of `session-manager.ts` by AFK-5223 (SM6 of AFK-5132's plan): what
 * each turn held, what ends or rests a session as its turn ends, whether
 * and how its rest is judged, and the holds its rest arms. Composed by each
 * `LiveSession`, and reaching the session's core only through
 * `LiveSessionFace`.
 */

/** How much of a peer's message its event keeps for the transcript's marker (AFK-132). */
export const WOKEN_TEXT_LIMIT = 500;

/** What a `turn_woken` event says woke the turn (AFK-132): `wokenLine` in `transcript.ts` reads it. */
export function wokenPayload(turn: number, waker: CliWaker | null) {
  if (!waker) return { turn };
  if ("task" in waker) return { turn, task: waker.task };
  return { turn, from: waker.from, text: waker.text.slice(0, WOKEN_TEXT_LIMIT) };
}

/** What a session a work review revived reads as at its rest (AFK-1088). */
const REVIEWED_LINE = "reviewed its finished work";

/** What a turn that stored a card for the user rests on (AFK-588). */
export const STORED_CARD_LINE = "waiting on your answer in the Inbox";

/** Whether a rest is a stored card's, where a session at rest since before AFK-7215 or AFK-7231 still reads the words of then. */
export const isStoredCardLine = (line: string | null | undefined): boolean =>
  line === STORED_CARD_LINE || line === "waiting on your answer to the card" || line === "waiting on your answer to its card";

/**
 * What kind of session this is, in the two words the classifier is shown:
 * `do/todo`, `explore/product`. The job is what a session
 * was started to be (adr/0006) and the altitude is what it was started on,
 * and between them they say whether an unanswered question is a grilling
 * waiting on the user or a report nobody has to read.
 *
 * Read off the row each time rather than held, because this is asked once a
 * turn and a revived session's row is the only thing that survived.
 */
export async function sessionKind(sessionId: string): Promise<string> {
  const record = await getSession(sessionId);
  if (!record) return "unknown";
  return `${record.job}/${record.altitude}`;
}

/**
 * Is this session one the platform may end from a `finished` verdict
 * (AFK-265)?
 *
 * Every job but a Do. A Do is excluded on
 * purpose and not by oversight: `close_todo` is a write with an outcome, not
 * a claim about a conversation, and its *absence* is what the ready sweep
 * reads as a halt. Ending a Do that merely sounded finished would close that
 * loop with nothing written in it.
 *
 * What that leaves is a Do sitting live on a todo nobody closed, and until
 * AFK-292 it sat there green and off the bell. It does not end here; it comes
 * back to you instead, through `guardFinished`.
 *
 * A product manager whose current deck still had an unanswered slide was
 * excluded too (AFK-380), waiting for a day's sitting rather than finished,
 * until AFK-1955 retired the recurring deck. A kick-off needs no live
 * session kept: each of its inputs reaches the live product manager, or
 * wakes one with the sitting's rules (`sitting.ts`).
 *
 * Read off the row rather than held, for `sessionKind`'s reason: a revived
 * session's row is the only thing that survived.
 */
export async function endsOnFinish(sessionId: string): Promise<boolean> {
  const session = await getSession(sessionId);
  if (!session) return true;
  if (session.job === "do") return false;
  // A click op's driver whose run is live (AFK-11406) is ended by its idle
  // end instead, which signs out first: the finish hold's end would leave
  // its browser signed in as the approver until the session went.
  if (isDriver(session)) return !(await driverRunLive(sessionId));
  return true;
}

/**
 * Whether this session's todo is still open — true, false, or null for a
 * session that has no todo.
 *
 * The one thing the caller can see that the rubric cannot, and the reason the
 * plan's last open question was answerable at all: a Do that reports itself
 * finished without having called `close_todo` may be finished, or may have
 * stopped short. AFK-267 recorded it beside every verdict and acted on none
 * of them, so the rule could be scored before anything believed it; AFK-292
 * scored it and `guardFinished` now believes it. What the guard is told is
 * `restTodoOpen`, which is this plus the two cases where the question does
 * not apply.
 */
async function todoStillOpen(sessionId: string): Promise<boolean | null> {
  const record = await getSession(sessionId);
  if (!record || record.altitude !== "todo") return null;
  return (await getTodo(record.attachId))?.state === "open";
}

/** Who a turn's verdict is for, as its one-turn line names it (AFK-8162): the session, and its todo's ref where it is on one. */
async function verdictFor(sessionId: string): Promise<OneTurnFor> {
  const record = await getSession(sessionId);
  const todo = record?.altitude === "todo" ? (await getTodo(record.attachId))?.ref : undefined;
  return { session: sessionId, ...(todo ? { todo } : {}) };
}

/**
 * The one line of a tool call worth showing: what the caller said it was
 * doing. `Bash` and `Agent` carry a real `description`; everything else is
 * named by whatever it is most recognisably about.
 *
 * Copied from the shape AFK-260's `extract.py` used, so a replayed turn and a
 * live one are described to the model in the same words.
 */
function toolDescription(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  for (const key of ["description", "title", "file_path", "skill", "command", "pattern"]) {
    const value = i[key];
    if (typeof value === "string" && value) return value.slice(0, 90);
  }
  return "";
}

/**
 * `git` … `commit` in a Bash command, the two words in either order of
 * distance but never adjacent-only — `/\bgit\b.*\bcommit\b/`, not the literal
 * string `"git commit"`, which would miss the prescribed `git -C <path>
 * commit -m …` form. Deliberately **not** `git -C` alone: AFK-150 made
 * `git -C <checkout> fetch origin` / `git -C <checkout> worktree add …` the
 * first thing almost every Do does, for its isolated checkout, often before
 * grilling finishes — matching bare `git -C` would read every session as
 * building from birth.
 */
const GIT_COMMIT_PATTERN = /\bgit\b.*\bcommit\b/;

/** Where a temporary directory may be, on this machine or as a session's own TMPDIR sees it. */
const TEMP_ROOTS = [...new Set([tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].map((r) => path.resolve(/*turbopackIgnore: true*/ r)))];

/**
 * Whether a file is in a drawing's scratch folder: `afk-design/<slug>/` under
 * a temporary directory, where the `afk:design` skill draws (AFK-847). A Do
 * draws while it is still grilling, so a write there is not building, and
 * counting it would release the origins its questions woke. Both halves, so
 * an `afk-design/` folder in a checkout still reads as building.
 */
export function drawsInScratch(file: unknown): boolean {
  if (typeof file !== "string" || !path.isAbsolute(file)) return false;
  const f = path.resolve(/*turbopackIgnore: true*/ file);
  return f.split(path.sep).includes("afk-design") && TEMP_ROOTS.some((r) => f.startsWith(r + path.sep));
}

/**
 * Whether one tool call shows a session building rather than still grilling:
 * an `Edit`/`Write` call, or a `git … commit` in Bash, whichever comes first
 * (AFK-369). It is what releases the origins a Do's questions woke (AFK-178)
 * now that no `set_stage` call says grilling is over (AFK-574).
 *
 * Neither alone is enough — measured over every Do session that ever reached
 * Implement, Edit/Write missed 46% of them (auto mode has sessions make most
 * file changes through Bash: `sed`, a heredoc, a short script), while the
 * commit signal caught 98% (152/155) but a median 55% of the way through the
 * session, against 28% for Edit/Write. Detecting a file write inside an
 * arbitrary Bash command (`sed -i`, `cat > f`, `tee`, `>>`) is a known,
 * accepted gap: a late release costs only an origin held awake a little
 * longer, and the asker going idle releases it anyway (`watchRoute`).
 */
export function startsBuilding(name: string, input: unknown): boolean {
  const i = (input ?? {}) as Record<string, unknown>;
  if (name === "Edit" || name === "Write") return !drawsInScratch(i.file_path);
  // An afk-tool call's heredoc may mention a commit without making one (AFK-7505).
  return name === "Bash" && typeof i.command === "string" && GIT_COMMIT_PATTERN.test(i.command) && !isAfkToolCall(i.command);
}

/**
 * Does this tool name discharge a taken finding (AFK-344), the way a card
 * does? A product manager has none to raise for an ordinary one —
 * `roleLooseEndMoves` has it file or decline on the answer itself — so
 * `recordTurn` treats `add_todo`/`edit_doc` as its version of a card, and
 * `holdsTakenFinding` (`store/sessions.ts`) reads the resulting
 * `finding_discharged` event the same loose way it reads a real one: on the
 * tool name alone, not on whether this particular call was about the
 * finding.
 */
export function dischargesFinding(toolName: string): boolean {
  return DISCHARGING_TOOLS.has(toolName);
}

/**
 * Filing it, or folding it into a todo or a document that already holds the
 * rest: `update_todo` and `edit_todo` since AFK-304, which found origins
 * settling a finding into an existing todo and still read as holding it.
 */
const DISCHARGING_TOOLS = new Set([
  "mcp__harness__add_todo",
  "mcp__harness__edit_doc",
  "mcp__harness__update_todo",
  "mcp__harness__edit_todo",
]);

const g = globalThis as unknown as { __afkAdoptedNudge?: { at: number } };

/**
 * When the last ask nudge an adoption armed goes (AFK-862), or 0 before any,
 * on `globalThis` (AFK-1117) so adoptions in either copy are spaced together.
 */
const adoptedNudge = (g.__afkAdoptedNudge ??= { at: 0 });

/**
 * The least gap between two ask nudges an install's adoptions arm (AFK-862),
 * as AFK-764's first-boot wakes are spaced (`REWRITE_SPACING_MS`).
 */
export const ADOPTED_NUDGE_SPACING_MS = 15_000;

/**
 * When an ask nudge an adoption arms for `due` goes (AFK-862): no sooner
 * than now, nor than `ADOPTED_NUDGE_SPACING_MS` after the last one. An install adopts
 * every runner at once, and those resting on asking past their cool-down
 * are all due at once; a burst of turns at boot competes with OpenBao and
 * the VM's memory, which is why AFK-764's first-boot wakes are spaced too
 * (AFK-780).
 */
export function spaceAdoptedNudge(due: number): number {
  const at = Math.max(due, Date.now(), adoptedNudge.at + ADOPTED_NUDGE_SPACING_MS);
  adoptedNudge.at = at;
  return at;
}

/**
 * Compact the product manager whose deck has just settled (AFK-478), so
 * it presents the sitting and answers the day's routed questions from a
 * summary instead of re-reading assembly's ~850k tokens every turn. The
 * one path every assembled settle goes through — the first rest, the
 * sweep's quiet grace, and `finish_assembly` — so all of them compact the
 * same way. The tool's waits for the rest after it
 * (`compactFinishedAssembly`), since a `/compact` queued mid-turn would
 * drop that rest's verdict.
 *
 * A no-op for a failed deck, and for an assembler no longer live: a
 * session gone has no context to carry, and reviving one to compact it
 * would pay the very read this saves. A joined preparation compacts too —
 * the user waits about two minutes, sees it as Compacting, and can stop
 * it. A sitting opened meanwhile queues behind it, as any message does.
 */
export async function compactAssembler(deck: DemoDeck): Promise<boolean> {
  if (!deck.assembledAt || !deck.assemblySessionId) return false;
  const live = liveSessions.live.get(deck.assemblySessionId);
  if (!live || !isLiveStatus(live.status)) return false;
  const slides = (await listSlidesForDeck(deck.id)).length;
  return await live.compactOnPlatform(assemblyCompactCommand(slides), {
    type: "assembly_compacted",
    payload: { deck: deck.id, slides },
  });
}

/** Whether this is an exploration's session, at product or client altitude (AFK-14835), whose rest asking a person the idle hold ends too (AFK-13839). A client's conversation reader is no exploration. */
export const exploresOn = (record: SessionIdentity | null): boolean => (record?.altitude === "product" || record?.altitude === "client") && record.job === "explore";

/** Whether the idle hold covers a session of this identity (AFK-8246, AFK-8272): a role's at product altitude, or an exploration's at product or client altitude (AFK-14835). */
export const idlesOn = (record: SessionIdentity | null): boolean => (record?.altitude === "product" && isRoleJob(record.job)) || exploresOn(record);

/** Whether this is a click op's driver (AFK-10220), whose idle end signs it out (AFK-11406). */
const isDriver = (record: SessionIdentity | null): boolean => record?.altitude === "product" && JOB_PROFILE[record.job].family === "driver";

/** Whether this is afk's go-ahead check (AFK-10942), which answers or passes on once and ends. */
const isCheck = (record: SessionIdentity | null): boolean => record?.altitude === "product" && JOB_PROFILE[record.job].family === "check";

/** Whether this is a filed conversation's reader (AFK-14297), which reads and records once and ends. */
export const readsConversation = (record: SessionIdentity | null): boolean => record?.altitude === "client" && record.job === "conversation";

/** Whether this is a Verify session, of any kind (AFK-2008). */
const isVerify = (record: SessionIdentity | null): boolean => record?.altitude === "product" && JOB_PROFILE[record.job].family === "verify";

/** Whether this is a Do on a todo in a mode still in use: the park's (`parkable`) and a wordless rest's (AFK-9994). */
const doOnTodo = (record: SessionIdentity | null): boolean =>
  record?.job === "do" && record.altitude === "todo" && !isRetiredMode(record.mode);

/**
 * Whether a turn that said nothing rests this session `stalled` (AFK-9176):
 * those the idle hold covers, and a Do on a todo (AFK-9959), which the park
 * then ends as it ends any stalled Do (AFK-892). With no rest, a Do read as
 * asking, so the ask nudge started another turn that failed the same way.
 */
const restsWordless = (record: SessionIdentity | null): boolean => idlesOn(record) || doOnTodo(record);

/**
 * How long a Do held open for one more turn on a peer's lost message waits
 * for that turn to begin (AFK-10898). The word is already in its input, so
 * the CLI begins the turn as soon as it has written the result; this bounds
 * a word its engine took and will start no turn for. It is the grace a
 * finishing process already has to outlive the close of its input
 * (`CLOSE_GRACE_MS`), so the hold keeps a finished Do's pod no longer than
 * its close would.
 */
export const LOSS_TURN_WAIT = { ms: CLOSE_GRACE_MS };

/**
 * How long a Do with other questions out is kept from parking on them while
 * an answer told to it waits to be read (AFK-15345): `LOSS_TURN_WAIT`'s
 * bound, for the same reason, since that message too is already in its input.
 */
export const ANSWER_TURN_WAIT = { ms: CLOSE_GRACE_MS };

/** What may end or rest a session as its turn ends, and what it is to the gate on compacting before a rest (AFK-5687). */
type TurnEndCheck = [RestCause["kind"], () => Promise<unknown>];

export class SessionTurnEnds {
  constructor(private readonly session: LiveSessionFace) {}

  /** A role's own ends put off while a subagent it launched runs (AFK-15176). */
  readonly keep = new SubagentKeep(this.session);

  /** Whether a turn of this session's that said nothing rests it `stalled` (`restsWordless`). */
  private async restsWordless(): Promise<boolean> {
    return restsWordless(await this.session.identity());
  }

  private get id(): string {
    return this.session.id;
  }
  private get status(): SessionStatus {
    return this.session.status;
  }

  /**
   * When this session last finished a turn and went idle, or 0 (AFK-555): a
   * role routed to that dies with no rest since the route never read it, so
   * what was routed to it is held for the role rather than forwarded.
   * Dying is not resting here, unlike `backstopRest`.
   */
  lastRestAt = 0;

  /**
   * What waits for this turn to end, by key (AFK-945): words held out of a
   * session finishing (`holdsWordsForTurnEnd`), run as it ends.
   */
  private atTurnEnd = new Map<string, () => Promise<unknown>>();

  /**
   * When this session last came to rest with nothing of its own still
   * working — `idle`, with no background task live that is not ambient —
   * or null while it is not (AFK-391). What the demo sweep reads to settle
   * an assembly whose rest never got a verdict: an idle session with a real
   * task live is waiting on itself, not abandoned, so the clock starts when
   * the tasks drain.
   *
   * In memory beside `restVerdict`, and for its reason: it describes a live
   * process, and a restart that loses it loses the session too.
   */
  private quietAt: number | null = null;

  /**
   * This session's rest (AFK-1107): its verdict, who has read it, and the
   * holds it arms, decided by `rest-holds.ts`'s `step`.
   */
  readonly atRest = new SessionAtRest({
    facts: (need) => this.restFacts(need),
    viewers: () => this.session.viewing.count,
    here: () => hereNow(this.id),
    markRead: (all, people) =>
      void this.session.inOrder(async () => {
        if (all) await markRestRead(this.id);
        else if (people.length > 0) await markRestRead(this.id, people);
      }).catch((e) => log.error("session-manager", `could not keep the read for ${this.id}`, e)),
    send: (hold) => this.sendNudge(hold),
    end: (effect) => this.endOnHold(effect),
    lifted: (waitedMs) => this.liftedWaiting(waitedMs),
    spaced: (at) => spaceAdoptedNudge(at),
    now: () => Date.now(),
  });

  /**
   * Where this session stood when the current turn began: the rest it was
   * at, read flag and all, or null where it had none (AFK-457). A turn that
   * other sessions' traffic started leaves the session here rather than
   * being judged; `settleTurn` carries it.
   */
  private standing: SessionRest | null = null;
  /**
   * Whose turn the standing rest came from, and whether the ask nudge had
   * already been answered on it (AFK-998): what a carried rest keeps, since
   * a peer's message leaves the session where it stood.
   */
  private standingUsers = false;
  private standingAnswered = false;
  /** When the current turn began — what the CLI transcript is searched around. */
  turnBegan = 0;

  /**
   * A turn beginning (AFK-457), from a rest or from a process's first turn:
   * where the session stood, taken before the status moves on from the rest
   * it describes. `setStatus` calls it.
   */
  turnBegins(): void {
    this.standing = this.rest;
    this.standingUsers = this.status === "idle" && this.session.presence.lastTurnUsers;
    this.standingAnswered = this.atRest.askNudge === "answering";
    this.turnBegan = Date.now();
    this.keep.turnBegan();
  }

  /**
   * Why this session stopped, as a surface reads it — the verdict with
   * whether it has been read (AFK-266). Null while it is running, and for the
   * seconds between a turn ending and the classifier answering.
   */
  get rest(): SessionRest | null {
    return this.atRest.rest;
  }

  /** What an idle adoption settles before the holds read it: the rest a wordless turn leaves (`restWordlessAdopted`), and an idle Verify's and an idle driver's end (`armVerifyIdle`, `armDriverIdle`). */
  async settleAdoptedIdle(): Promise<void> {
    await this.restWordlessAdopted();
    await this.armVerifyIdle();
    await this.armDriverIdle();
  }

  /**
   * An idle role's or exploration's session adopted with no rest after a
   * turn that said nothing (AFK-9176) takes the rest such a turn now ends
   * on, `stalled` on `WORDLESS_LINE`, so the hold the adoption arms next and
   * the next unattended wake's replace reach it. One that came to rest so
   * before this was written held its role until a person ended it. A Do
   * takes it too (AFK-9959), so the park the adoption arms ends it.
   *
   * A role's or an exploration's left with none by a turn that said
   * something (AFK-10855), whose verdict failed or died with the last
   * server, takes `stalled` on `UNJUDGED_LINE`, as such a turn now ends on.
   * A Do's is left as it was: with no rest it reads as asking, and the ask
   * nudge reaches it.
   */
  async restWordlessAdopted(): Promise<void> {
    if (this.rest) return;
    const record = await this.session.identity();
    if (!restsWordless(record)) return;
    const wordless = await lastTurnSaidNothing(this.id);
    if (!wordless && !idlesOn(record)) return;
    const verdict: RestVerdict = { state: "stalled", line: wordless ? WORDLESS_LINE : UNJUDGED_LINE };
    this.atRest.land(verdict);
    await this.session.record("rest", { ...verdict, carried: true, startedBy: wordless ? "wordless" : "unjudged", adopted: true, ms: 0 });
    this.atRest.noteRead();
  }

  /**
   * Why this session stopped, once a classifier has said (AFK-267): null
   * while a turn is running, and null again the moment the next one begins.
   */
  get restVerdict(): RestVerdict | null {
    return this.atRest.verdict;
  }

  /** See `quietAt`. */
  get quietSince(): number | null {
    return this.quietAt;
  }

  /** Start `quietAt`'s clock on the moment it becomes true, and stop it the moment it is not. */
  markQuiet() {
    const quiet = this.status === "idle" && !this.session.liveTasks.some((t) => !isAmbient(t));
    if (!quiet) this.quietAt = null;
    else this.quietAt ??= Date.now();
  }

  /**
   * What `guardFinished` is told about this session's todo (AFK-292) — the
   * stored state, or null where the question does not apply.
   *
   * Two things make it not apply, and both are about what the open todo is
   * evidence *of*. A session on its way out has parked or released its todo on
   * the user's own word, so the todo being open says nothing except that it
   * was parked — and a `needs_you` written into the `rest` record for a
   * session no surface will ever draw is noise in the one log AFK-291 scores.
   * A Do the platform woke to answer another session's questions (AFK-178) is
   * not at rest on its own todo at all; it is at rest on somebody else's
   * question, and that question is what moves it next — which is the same
   * carve-out the finish hold already makes, arriving from the other side.
   * `wokenByRoute` is cleared the moment the user speaks to it, so a Do you
   * have taken back is yours again and the rule applies to it.
   *
   * Read when the verdict lands rather than when the turn ended, because both
   * facts can change inside the settle.
   */
  private async restTodoOpen(): Promise<boolean | null> {
    if (this.session.finishing || this.session.wokenByRoute) return null;
    return await todoStillOpen(this.id);
  }

  /**
   * What `guardHoldingFinding` is told (AFK-296): has this session taken a
   * loose end over and not yet put a card to the user about it?
   *
   * `restTodoOpen`'s sibling, and it carves out the same first case. A
   * session on its way out has been ended on the user's own word, and a
   * `needs_you` written into the `rest` record for a session no surface will
   * ever draw is noise in the log AFK-291 scores. It does *not* carve out
   * `wokenByRoute`: an origin at rest between two batches is exactly the
   * session this is about, and it is not answering anybody else's question
   * about its own work — it is holding somebody's finding.
   */
  async restHoldingFinding(): Promise<boolean> {
    if (this.session.finishing) return false;
    return await holdsTakenFinding(this.id, QUESTIONS_TOOL);
  }

  /**
   * What `guard` is told (AFK-508): does this session's todo hold a wake it
   * named — a `rest_until` time or a `wait_for` — when the verdict lands?
   * Read then, not at the turn's end, because the park is written inside the
   * turn and the verdict lands after `ended`.
   */
  private async restNamedWake(): Promise<boolean> {
    const record = await this.session.identity();
    if (!record || record.altitude !== "todo") return false;
    const todo = await getTodo(record.attachId);
    return !!todo && todo.state === "open" && !!(todo.restAt || todo.waitOn);
  }

  /**
   * What `guard` and `guardAnswered` are told (AFK-9961): is this a session
   * afk itself wakes with what it waits on, a role's at product altitude or
   * an exploration's at either (`idlesOn`, AFK-14835), whose `waiting` rest
   * the idle hold ends?
   */
  private async restReportsBack(): Promise<boolean> {
    return idlesOn(await this.session.identity());
  }

  /**
   * Whether this is a Do parked on its todo's wait or rest (AFK-4483), so
   * its process ends. Not one woken only to answer another Do: the platform
   * puts that one back when its route settles (`wokenByRoute`). Nor one
   * with a background task of its own running whose wait is its own landing
   * or Verify, not yet ended, which a revive for what it was owed left
   * standing (AFK-12863): its task's notice starts its next turn, and that
   * end tells it live.
   */
  async holdsTodoWait(): Promise<boolean> {
    const record = await this.session.identity();
    if (this.session.wokenByRoute || record?.mode !== "do") return false;
    if (!(await this.restNamedWake())) return false;
    if (!this.session.liveTasks.some((t) => !isAmbient(t))) return true;
    const wait = (await getTodo(record.attachId))?.waitOn;
    return !(wait && (wait.kind === "landing" || wait.kind === "verify") && wait.outcome == null);
  }

  /** The turn a Do held its input open for, to hear a peer's lost message (AFK-10898), or null while it holds none. */
  private lossTurnFrom: number | null = null;

  /**
   * Whether a Do finishing on a todo no longer open holds a peer's lost
   * message told to it and never heard (AFK-10898): no revive comes to tell
   * it again, so its input stays open for one more turn, which the CLI
   * takes on the word already in its input, and closes at that turn's end.
   * Once only: where no turn has begun by {@link LOSS_TURN_WAIT}, the input
   * closes as it would have.
   */
  private async holdsForLoss(): Promise<boolean> {
    if (this.lossTurnFrom !== null) return false;
    const record = await this.session.identity();
    if (record?.altitude !== "todo" || record.mode !== "do") return false;
    if ((await getTodo(record.attachId))?.state === "open") return false;
    if ((await unheardDoMessagesOf(record.attachId, this.id, PEER_MESSAGE_LOST_EVENT)) === 0) return false;
    const from = this.session.turnsBegun;
    this.lossTurnFrom = from;
    log.info("session-manager", `${this.id} holds a peer's lost message it never heard, so its input stays open for one more turn`);
    setTimeout(() => {
      if (this.session.turnsBegun === from && !this.session.inputQueue.isClosed) this.session.closeInputToFinish();
    }, LOSS_TURN_WAIT.ms).unref?.();
    return true;
  }

  /**
   * Whether this Do's turn ended with an answer told to it in a message and
   * not yet read, the user's (AFK-15345) or a role's or origin's
   * (AFK-15354), so neither floor parks it on what else it has
   * out: its input stays open for the turn that reads the answer, and that
   * turn's end parks it. Where no turn begins within {@link ANSWER_TURN_WAIT},
   * the floors park it then, and its revive tells the answer again.
   */
  private async holdsForAnswer(): Promise<boolean> {
    const record = await this.session.identity();
    if (!doOnTodo(record)) return false;
    if (!(await hasUnreadAnswer(record!.attachId, this.id))) return false;
    const from = this.session.turnsBegun;
    // Read now: once this turn's end is over, a person in it no longer counts.
    const present = this.session.addresseePresent;
    setTimeout(() => {
      void this.parkUnread(from, present).catch((e) => log.error("session-manager", `could not park ${this.id}, whose answer started no turn`, e));
    }, ANSWER_TURN_WAIT.ms).unref?.();
    return true;
  }

  /** The floors `holdsForAnswer` kept back, where this session is still idle on the turn `from`. */
  private async parkUnread(from: number, present: boolean): Promise<void> {
    if (!this.idleOn(from)) return;
    const spec = this.session.spec;
    const parked = !present && (await spec?.parkOnSitting?.());
    if (parked || (await spec?.parkOnHeld?.())) this.session.endAfterTurn();
  }

  /** The floors that park a Do whose turn ends with questions out and no wait of its own, as `turnEnded` runs them. */
  private parkFloors(): TurnEndCheck[] {
    const session = this.session;
    let unread = false;
    return [
      // An answer in a message it has yet to read keeps both from parking it (AFK-15345).
      ["other", async () => (unread = await this.holdsForAnswer())],
      // The floor under a deferral (AFK-528): a Do that ends its turn with
      // questions out with the sitting, and no wait of its own, is parked on
      // them — its process ends, and their answer revives it.
      ["sitting", async () => !unread && (await session.spec?.parkOnSitting?.()) && session.endAfterTurn()],
      // And under a hold (AFK-555): questions held for a role park it the same way.
      ["held", async () => !unread && (await session.spec?.parkOnHeld?.()) && session.endAfterTurn()],
    ];
  }

  /** Whether this is a Verify, of any kind, whose round has ended (AFK-1746, AFK-2008): it recorded its verdict, or lapsed. */
  private async endsOnVerdict(): Promise<boolean> {
    if (!isVerify(await this.session.identity())) return false;
    const of = await roundOfSession(this.id);
    return of !== null && of.round.state !== "running";
  }

  /** Whether this is a Verify whose round still runs: it has recorded no verdict (AFK-11200). */
  private async roundRuns(): Promise<boolean> {
    if (!isVerify(await this.session.identity())) return false;
    return (await roundOfSession(this.id))?.round.state === "running";
  }

  /** The timer `armVerifyIdle` set, while one waits. */
  private verifyIdleTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * A Verify whose turn ended with its round still running (AFK-11200): it
   * takes no messages, so nothing would move it, and it held its pod and its
   * round until a person ended it. It is ended `VERIFY_IDLE_MS` on, unless a
   * turn begins first, and its round lapses by its kind's sweep, which reads
   * why it ended. Armed at each such turn's end and at an idle adoption; a
   * session that is no Verify, or whose round has ended, arms nothing.
   */
  async armVerifyIdle(): Promise<void> {
    this.clearVerifyIdle();
    if (!(await this.roundRuns())) return;
    // Another arm may have set one while the reads were out.
    this.clearVerifyIdle();
    const seq = this.session.turnsBegun;
    this.verifyIdleTimer = setTimeout(() => {
      this.verifyIdleTimer = null;
      void this.endIdleVerify(seq).catch((e) => log.error("session-manager", `could not end idle Verify ${this.id}`, e));
    }, VERIFY_IDLE_MS);
    this.verifyIdleTimer.unref?.();
  }

  /** Whether this session is still idle on the turn `seq`, and not on its way out. */
  private idleOn(seq: number): boolean {
    if (this.status !== "idle" || this.session.finishing) return false;
    return this.session.turnsBegun === seq;
  }

  private clearVerifyIdle(): void {
    if (this.verifyIdleTimer) clearTimeout(this.verifyIdleTimer);
    this.verifyIdleTimer = null;
  }

  /**
   * End a Verify still idle on the turn `seq` with its round running. One
   * waiting on a background task of its own is armed again instead, since
   * that task's notice starts its next turn.
   */
  private async endIdleVerify(seq: number): Promise<void> {
    if (!this.idleOn(seq)) return;
    if (this.session.liveTasks.some((t) => !isAmbient(t))) return await this.armVerifyIdle();
    if (!(await this.roundRuns()) || !this.idleOn(seq)) return;
    log.info("session-manager", `${this.id} is a Verify idle ${VERIFY_IDLE_MS / 60_000} minutes with no verdict, so afk ends it`);
    await this.session.record("session_ended", { ...VERIFY_IDLE_END });
    this.session.endAfterTurn();
  }

  /** The timer `armDriverIdle` set, while one waits. */
  private driverIdleTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * A click op's driver whose turn ended with its run still live
   * (AFK-11406): it takes no messages, so nothing would move it, and its
   * browser stayed signed in as the approver until a person pressed Stop.
   * `endIdleDriver` signs it out and ends it `DRIVER_IDLE_MS` on, unless a
   * turn begins first, and a keeper it reads arms it again for when that
   * lapses. Armed at each turn's end, whatever its rest, and at an idle
   * adoption, counted from then: a person's control of the screen is held in
   * the server's memory, so none survives the adoption to be read. `since`
   * is where a held screen's bound counts from; a session that is no
   * driver's, or whose run has ended, arms nothing.
   */
  async armDriverIdle(since = Date.now(), delayMs = DRIVER_IDLE_MS): Promise<void> {
    this.clearDriverIdle();
    if (!isDriver(await this.session.identity())) return;
    if (!(await driverRunLive(this.id))) return;
    // Another arm may have set one while the reads were out.
    this.clearDriverIdle();
    const seq = this.session.turnsBegun;
    this.driverIdleTimer = setTimeout(() => {
      this.driverIdleTimer = null;
      void this.endIdleDriver(seq, since).catch((e) => log.error("session-manager", `could not end idle driver ${this.id}`, e));
    }, delayMs);
    this.driverIdleTimer.unref?.();
  }

  private clearDriverIdle(): void {
    if (this.driverIdleTimer) clearTimeout(this.driverIdleTimer);
    this.driverIdleTimer = null;
  }

  /**
   * End a driver still idle on the turn `seq` with its run live. One
   * waiting on a background task of its own is armed again another
   * `DRIVER_IDLE_MS` on, since that task's notice starts its next turn;
   * `endIdleDriver` answers when to look again for its own keepers.
   */
  private async endIdleDriver(seq: number, since: number): Promise<void> {
    if (!this.idleOn(seq)) return;
    if (this.session.liveTasks.some((t) => !isAmbient(t))) return await this.armDriverIdle(since);
    const again = await endIdleDriver(this.id, since, {
      stillIdle: () => this.idleOn(seq),
      end: async (mark) => {
        log.info("session-manager", `${this.id} is a click op driver idle with its run live, so afk signed it out and ends it`);
        await this.session.record("session_ended", mark);
        this.session.endAfterTurn();
      },
    });
    if (again !== null) await this.armDriverIdle(since, again);
  }

  /**
   * End a scheduled pass that has stamped, unless a person is in its turn or
   * a subagent it launched still runs (AFK-15176), whose report the turn it
   * starts brings: that turn's end decides again, and the ceiling ends it.
   */
  private async endOnStamp(): Promise<void> {
    const holds = async () => !this.session.presence.present && (await this.endsOnStamp());
    if (!(await holds())) return;
    const run = async () => {
      await this.session.record("session_ended", { by: "finished", stamped: true });
      this.session.endAfterTurn();
    };
    if (await this.keep.putsOff({ end: "stamp", holds, run })) return;
    await run();
  }

  /**
   * Whether this session is a scheduled pass that has stamped (AFK-1018,
   * AFK-1906), and so ends at its turn's end: the tech lead or the UX manager
   * woken with `SCHEDULED_PASS_TASK`, read off its first prompt as its guard
   * is (`scheduledPassOf`), whose pass's stamp on the product is no older
   * than the session. A Run now's prompt is the bare task, and is untouched.
   */
  private async endsOnStamp(): Promise<boolean> {
    const record = await this.session.identity();
    if (record?.altitude !== "product" || (record.job !== "tech_lead" && record.job !== "ux_manager")) return false;
    const pass = scheduledPassOf((await firstPromptBySession([this.id]))[this.id]);
    if (!pass || PASS_ROLE[pass] !== record.job) return false;
    const [row, product] = await Promise.all([getSession(this.id), getProduct(record.attachId)]);
    const stamped = product?.[PASS_LAST_AT_FIELD[pass]];
    return !!row && !!stamped && Date.parse(stamped) >= Date.parse(row.createdAt);
  }

  /**
   * What `guardStagedQuestions` is told (AFK-706): has this session questions
   * of its own still waiting on the user as stored questions — staged for the
   * sitting, or stored Inbox cards? A Do's are its todo's, whichever of its
   * sessions asked them, as `storedCardsForSession` draws them; anyone
   * else's are its own. Not for a session on its way out, which is asking
   * nothing.
   */
  private async restStagedQuestions(): Promise<boolean> {
    if (this.session.finishing) return false;
    const record = await this.session.identity();
    if (!record) return false;
    const open =
      record.altitude === "todo" && record.mode === "do"
        ? await openDeferredQuestionsFor(record.attachId)
        : await openDeferredQuestionsOfSession(this.id);
    return open.length > 0;
  }

  /**
   * Run `fn` once the turn now running is over: after its result,
   * or as the session ends, whichever comes first. One per key: a second
   * call under a key already waiting is dropped, since the first, run then,
   * reads everything the second would.
   */
  whenTurnEnds(key: string, fn: () => Promise<unknown>): void {
    if (!this.atTurnEnd.has(key)) this.atTurnEnd.set(key, fn);
  }

  /**
   * Whether a word for this session waits for `whenTurnEnds` rather than
   * going in now: any word while it is finishing (AFK-1137, AFK-2018). A
   * session that asked to finish reads `idle` from its last result until its
   * process goes, and a word pushed in that second went into a stream
   * already closed — claimed told, never read. Held instead, it runs as the
   * session ends, when no live session is left and a revive or a wake
   * carries it. Mid-turn, every word goes in at once: the user's waited for
   * the turn's end only so the auto-mode classifier would credit them
   * (AFK-945, AFK-1013), and no session runs in auto mode now (AFK-1010).
   */
  holdsWordsForTurnEnd(): boolean {
    return (this.session.finishing && isLiveStatus(this.status)) || (this.session.inputQueue.isClosed && isLiveStatus(this.status));
  }

  flushTurnEnd(): void {
    const waiting = [...this.atTurnEnd.values()];
    this.atTurnEnd.clear();
    for (const fn of waiting) {
      void fn().catch((e) => log.error("session-manager", `what waited on ${this.id}'s turn could not run`, e));
    }
  }

  /**
   * Whatever this turn has said and done, kept for the classifier that reads
   * its end. A subagent's words are not the session's: a `parent_tool_use_id`
   * means this message came from inside an `Agent` call, and taking its text
   * as the turn's final message would classify the wrong conversation.
   */
  async recordTurn(message: SDKMessage & { type: "assistant" }) {
    if (message.parent_tool_use_id) return;
    for (const block of message.message.content) {
      if (block.type === "text") {
        if (block.text.trim()) this.session.turn.text = block.text.trim();
      } else if (block.type === "tool_use") {
        if (block.name === "mcp__harness__end_session") this.session.turn.endSession = true;
        if (block.name === "mcp__harness__rest_until") this.session.turn.restUntil = true;
        if (dischargesFinding(block.name) && await this.restHoldingFinding()) {
          await this.session.record("finding_discharged", { tool: block.name });
        }
        this.session.turn.tools.push({ name: block.name, description: toolDescription(block.input) });
        this.session.turn.handedOver = handOverStep(block.name, block.input) ?? this.session.turn.handedOver;
        this.session.turnToolNames.set(block.id, block.name);
        // Past grilling, this session no longer holds its origins awake
        // (AFK-178). Not that it is done asking: a loose end goes to the
        // origin at any point, and most go at the close (AFK-290). Such a
        // route wakes the origin again, which is what makes releasing it
        // here safe.
        if (startsBuilding(block.name, block.input)) reachRun.releaseOrigins(this.id);
      }
    }
  }

  /**
   * Arm the finish hold afresh on a session at rest `finished` that nothing
   * holds (AFK-1088): the last Do asking it has let go, and the hold that
   * fired while it asked returned and armed nothing again. One already
   * holding is left to its own timer.
   */
  async holdIfFinished() {
    await this.atRest.released(() => endsOnFinish(this.id));
  }

  /**
   * End this role's or exploration's session, at product or client altitude
   * (`idlesOn`, AFK-14833, AFK-14835), now to make room for a session or a check's
   * pod waiting on its cell, whose pool can't add a node (AFK-11533, AFK-14628),
   * where it rests as `endsForRoom` reads: the facts the idle hold re-checks
   * on firing, read now. A click op's driver is left to its own idle end,
   * which signs it out first (AFK-11406). It ends as the idle hold ends one,
   * so it comes back as an idle-ended session does, and its `session_ended`
   * names the work it made room for. True where it ended.
   */
  async endForRoom(roomFor: { ref: string | null; job: string }): Promise<boolean> {
    if (isDriver(await this.session.identity())) return false;
    const facts = await this.restFacts({ idles: true, idleHeld: true });
    if (!endsForRoom(facts)) return false;
    // An exploration asking a person (AFK-13839) is marked so, as the idle hold marks it.
    const asking = facts.explores === true && facts.rest?.state === "needs_you";
    await this.session.record("session_ended", { by: "afk", idle: true, ...(asking ? { asking: true } : {}), roomFor });
    this.session.endAfterTurn();
    return true;
  }

  /** Whether `endForRoom` would end this session now, read from the same facts and ending nothing (AFK-14642): what `read_queue` says of it. */
  async mayEndForRoom(): Promise<boolean> {
    if (isDriver(await this.session.identity())) return false;
    return endsForRoom(await this.restFacts({ idles: true, idleHeld: true }));
  }

  /**
   * Whether afk is still asking this session before listing it as asking
   * you (AFK-803): its cool-down is running, or the nudge is on its way.
   */
  get asksFirst(): boolean {
    return this.atRest.asksFirst;
  }

  /**
   * This session as its holds read it (AFK-1107): the facts each re-checks
   * when it fires. The queries first, then its own fields, so those are as
   * they stand once the reads are back.
   */
  private async restFacts(need: FactsNeeded): Promise<RestFacts> {
    const record = need.todo || need.parkable || need.idles ? await this.session.identity() : null;
    const todo = need.todo && record?.altitude === "todo" ? await getTodo(record.attachId) : null;
    const idling: Pick<RestFacts, "idles" | "explores"> = need.idles ? { idles: idlesOn(record), explores: exploresOn(record) } : {};
    const idleHeld = idling.idles && record && need.idleHeld ? await this.idleHeld(record) : undefined;
    return {
      status: this.status,
      rest: this.rest,
      finishing: this.session.finishing,
      endedByHand: this.session.endedByHand,
      userTurn: this.session.userTurn,
      asked: this.session.revivedBy.size > 0,
      realTask: this.session.liveTasks.some((t) => !isAmbient(t)),
      humanWatcher: this.session.liveTasks.some(isHumanWatcher),
      viewers: this.session.viewing.count,
      parkable: doOnTodo(record),
      todoOpen: todo ? todo.state === "open" : null,
      todoWakes: todo ? Boolean(todo.restAt || todo.waitOn || todo.awaits) : null,
      ...idling,
      ...(idleHeld === undefined ? {} : { idleHeld }),
    };
  }

  /**
   * Whether something of this role's or exploration's session's own holds
   * it up, so the idle hold leaves it (AFK-8246): a finding it took and owes a card for
   * (AFK-344), its account's usage window, or the product's open sitting it
   * presents, the one session a sitting's stage follows (AFK-449), read only
   * at product altitude, since a client has no sitting (AFK-14835). A read
   * that fails holds it, so the hold only ever ends what it has read.
   */
  private async idleHeld(record: SessionIdentity): Promise<boolean> {
    try {
      if (await holdsTakenFinding(this.id, QUESTIONS_TOOL)) return true;
      if ((await listLimitedSessions()).some((s) => s.id === this.id)) return true;
      if (record.altitude !== "product") return false;
      const deck = await currentDeckForProduct(record.attachId);
      return !!deck && deck.heldAt === null && deck.presentingSessionId === this.id;
    } catch (e) {
      log.warn("session-manager", `could not read what holds session ${this.id} up, so the idle hold keeps it`, e);
      return true;
    }
  }

  /** The ask nudge's message (AFK-803). */
  private async sendAskNudge(): Promise<void> {
    await this.session.sendPlatformMessage(ASK_NUDGE_MESSAGE, { type: "ask_nudged", payload: {} });
  }

  /** The close nudge's message, naming the Do's todo (AFK-432). */
  private async sendCloseNudge(): Promise<void> {
    const record = await this.session.identity();
    const todo = record?.altitude === "todo" ? await getTodo(record.attachId) : null;
    if (!todo) return;
    await this.session.sendPlatformMessage(closeNudgeMessage({ ref: todo.ref, title: todo.title }), {
      type: "close_nudged",
      payload: { todo: todo.ref },
    });
  }

  /** A hold's message into the session, each named. */
  private async sendNudge(hold: "close_nudge" | "ask_nudge" | "no_wake" | "ceiling_told"): Promise<void> {
    switch (hold) {
      case "ask_nudge":
        return this.sendAskNudge();
      case "no_wake":
        return this.sendNoWake();
      case "close_nudge":
        return this.sendCloseNudge();
      case "ceiling_told":
        return this.sendCeilingTold();
    }
  }

  /**
   * The hour ceiling's first firing on a Do it would park (AFK-13477): one
   * whose own sandbox copy holds it is parked on that copy as the ceiling's
   * park would (AFK-10914), since no Inbox item comes of that park; any
   * other is told its task has run an hour.
   */
  private async sendCeilingTold(): Promise<void> {
    if (await this.parkedOnOwnCopy()) {
      this.session.endAfterTurn();
      return;
    }
    const record = await this.session.identity();
    const todo = record?.altitude === "todo" ? await getTodo(record.attachId) : null;
    if (!todo) return;
    await this.session.sendPlatformMessage(ceilingToldMessage({ ref: todo.ref, title: todo.title }), {
      type: "ceiling_told",
      payload: { todo: todo.ref },
    });
  }

  /** The no-wake message, naming the Do's todo (AFK-3840), sent where the park would otherwise act. */
  private async sendNoWake(): Promise<void> {
    const record = await this.session.identity();
    const todo = record?.altitude === "todo" ? await getTodo(record.attachId) : null;
    if (!todo) return;
    await this.session.sendPlatformMessage(noWakeMessage({ ref: todo.ref, title: todo.title }), {
      type: "no_wake_told",
      payload: { todo: todo.ref },
    });
  }

  /**
   * A hold ends the session: held `finished` (AFK-265), parked (AFK-892), a
   * role or an exploration idle on a rest nothing of its own ends (AFK-8246, AFK-8272),
   * or a Do whose todo someone else closed, which has nothing to rest on
   * (AFK-804's `endForClose` catches a close while it lives, and this the rest).
   */
  private async endOnHold(effect: Extract<HoldEffect, { type: "end" }>): Promise<void> {
    if (await this.finishPutOff(effect)) return;
    // A role or an exploration idle on a rest nothing of its own ends
    // (AFK-8246, AFK-8272): what it waits on reaches its role or revives
    // it, so it ends as the finish hold ends one.
    if (effect.by === "idle") {
      await this.session.record("session_ended", { by: "afk", idle: true, ...(effect.asking ? { asking: true } : {}) });
      this.session.endAfterTurn();
      return;
    }
    if (effect.by === "closed") {
      const record = await this.session.identity();
      const todo = record ? await getTodo(record.attachId) : null;
      if (todo) await this.session.endForClose({ ref: todo.ref, outcome: todo.outcome, closedBy: null, closer: "someone else" });
      return;
    }
    // The hour ceiling on a Do whose own sandbox copy is queued or being made
    // parks it on that copy instead (AFK-10914): the copy keeps its place and
    // its cluster, and the park sweep revives the Do once it is ready. One
    // whose copy is ready rests on the clock beside it (AFK-11117).
    if (await this.ceilingParksOnOwnCopy(effect)) {
      this.session.endAfterTurn();
      return;
    }
    await this.parkOrFinish(effect);
  }

  /** Whether `effect` is the hour ceiling's park, and parked this Do on its own sandbox copy (AFK-10914) or rested it beside a ready one (AFK-11117). */
  private async ceilingParksOnOwnCopy(effect: Extract<HoldEffect, { type: "end" }>): Promise<boolean> {
    if (effect.by !== "parked" || effect.why !== "waiting") return false;
    return await this.parkedOnOwnCopy();
  }

  /**
   * Whether the finish hold's end is put off for a subagent a role launched
   * (AFK-15176): the turn its report starts rests again, and that rest's own
   * finish hold decides, or the ceiling ends it on the rest it put off.
   */
  private async finishPutOff(effect: Extract<HoldEffect, { type: "end" }>): Promise<boolean> {
    if (effect.by !== "finished") return false;
    const holds = () => this.status === "idle" && this.rest?.state === "finished";
    return await this.keep.putsOff({ end: "finish", holds, run: () => this.parkOrFinish(effect) });
  }

  /** The hold's park, or its finish, compacting a large context first (AFK-5687). */
  private async parkOrFinish(effect: Exclude<Extract<HoldEffect, { type: "end" }>, { by: "closed" | "idle" }>): Promise<void> {
    const park = async () => {
      if (effect.by === "finished") await this.session.record("session_ended", { by: "finished" });
      else await this.recordParked(effect.why);
      this.session.endAfterTurn();
    };
    // afk's park stalled or still asking runs while the Do is idle (AFK-5687):
    // one with a large context compacts first, finishing with its input open,
    // and is parked once that ends, so it never reads as compacting after it ended.
    if (effect.by !== "finished" && !this.session.finishing) {
      this.session.finishing = true;
      const parkCompacted = async () => {
        await this.recordParked(effect.why);
        this.session.closeInputToFinish();
      };
      if (await this.session.compactBeforeRest({ kind: "park", why: effect.why }, parkCompacted)) return;
      this.session.finishing = false;
    }
    await park();
  }

  /**
   * Whether this Do, past the hour ceiling, was parked on the copy it asked
   * for first of its own sandbox copies still queued or being made
   * (AFK-10914), written onto its todo as `wait_for` writes it, or, holding
   * only ready ones, rested on the clock beside them as `rest_until` writes
   * it (AFK-11117), which keeps them and the run inside. A read that fails
   * parks it as before.
   */
  private async parkedOnOwnCopy(): Promise<boolean> {
    const record = await this.session.identity();
    if (record?.job !== "do" || record.altitude !== "todo") return false;
    try {
      const on = await ceilingCopyWait(this.id);
      if (on) return (await setTodoWait(BY_PLATFORM, record.attachId, { on, why: COPY_CEILING_WHY })) !== null;
      const rest = await ceilingReadyRest(this.id, Date.now());
      if (!rest) return false;
      return (await setTodoRest(BY_PLATFORM, record.attachId, rest)) !== null;
    } catch (e) {
      log.warn("park", `the copy wait for ${this.id}`, e);
      return false;
    }
  }

  /**
   * afk parks this session (AFK-2973, AFK-4197): its `session_ended`, with
   * what a Do's park leaves ahead of main where it leaves anything, read
   * once here and appended to its todo (AFK-7028). A read that fails parks
   * it all the same.
   */
  private async recordParked(why: ParkedWhy): Promise<void> {
    const record = await this.session.identity();
    const ahead =
      record?.job === "do" && record.altitude === "todo"
        ? await noteAheadAtPark(record.attachId, new Date()).catch((e) => {
            log.warn("park", `ahead of main for ${this.id}`, e);
            return null;
          })
        : null;
    await this.session.record("session_ended", { by: "afk", parked: why, ...(ahead ? { ahead } : {}) });
  }

  /**
   * Whether a turn-end buzz still holds when its grace is up, or why not
   * (AFK-456): only while idle, unwatched and in a turn the user started.
   */
  private restWarrant() {
    return sessionWarrant({ movedOn: this.status !== "idle", viewer: this.session.addresseeWatching, notYourTurn: !this.session.userTurn });
  }

  /**
   * The ceiling has turned a `waiting` rest into needing you (AFK-569),
   * keeping the model's line behind its prefix and `said: "waiting"`: written
   * as a `rest` event marked `ceiling`, and in a turn the user started it
   * buzzes as a turn-end does; outside one it is an Inbox item.
   */
  private async liftedWaiting(waitedMs: number): Promise<void> {
    const tasks = this.session.liveTasks;
    await this.session.record("rest", {
      ...this.restVerdict,
      ceiling: true,
      waitedMs,
      realTasks: tasks.filter((t) => !isAmbient(t)).length,
      ambientTasks: tasks.filter(isAmbient).length,
      ms: 0,
    });
    notifySessionWaiting(
      this.id,
      () => this.restWarrant(),
      () => this.rest,
    );
  }

  /**
   * A turn has ended and the session is idle (AFK-1107): what may end or rest
   * it first, then whether the user was in it, then its verdict and what its
   * rest arms. One call from `pump`'s result branch.
   */
  async turnEnded(turn: TurnRecord): Promise<void> {
    // Its account's usage window (AFK-1230): a Do rests on its todo
    // until the reset, as `rest_until` does, and anything else waits on it
    // below, the verdict written rather than judged.
    const limited = this.session.usageLimited;
    this.session.usageLimited = null;
    this.keep.turnEnded();
    const refused = this.session.tokenRefused;
    this.session.tokenRefused = false;
    // What ends or rests a session as its turn ends, in order, each only
    // while nothing before it has set the session finishing.
    // Each says what it is to the gate on compacting before a rest (AFK-5687).
    const atTurnEnd: TurnEndCheck[] = [
      // Its cell gateway refused its own token (AFK-4197): every call from
      // its pod would meet the same refusal, so it ends now, parked, and a
      // message or Revive boots a fresh pod with a new token. Before the
      // rest, since a turn it would wait for could never run.
      ["other", async () => {
        if (!refused) return;
        await this.recordParked("refused");
        this.session.endAfterTurn();
      }],
      ...this.parkFloors(),
      // And under a new owner its subscription doesn't serve (AFK-1053).
      ["other", async () => this.session.ownerMoved && (await this.session.waitsAfterOwnerChange())],
      // And a pause of its cell (AFK-1188), once its turns run out: the turn
      // that read the pause may be this one or the next, so it rests only
      // where no next turn begins.
      ["other", async () => this.session.pausing && this.session.restOnceIdle()],
      // And a filed conversation's reader (AFK-14297): one turn, whether or
      // not it recorded, and on its account's usage window too, rather than
      // waiting live for the reset, since Read it again starts afresh from
      // the stored transcript (AFK-14150's answer of 18 Dec 2026). Before the
      // window's rest, which waits only a Do.
      ["other", async () => {
        if (!readsConversation(await this.session.identity())) return;
        await this.session.record("session_ended", { by: "finished", read: true, ...(limited ? { limited: true } : {}) });
        // In its filing mode (AFK-14300), a turn that filed nothing and was refused nothing leaves its Ask saying afk couldn't write it.
        const { filingSessionEnded } = await import("./person-state/filing");
        await filingSessionEnded(this.session.id);
        this.session.endAfterTurn();
      }],
      ["other", async () => limited && (await this.session.restOnUsageWindow(limited)) && (turn.restUntil = true)],
      // And a scheduled pass that has stamped (AFK-1018, AFK-1906): its
      // stamping turn and every turn after it — an answer's revive, a peer's
      // message — end with the turn, whatever the rest would say, so nothing
      // can hold its role into its next run. Not a turn the user is in.
      ["other", () => this.endOnStamp()],
      // And a Verify that has recorded its verdict (AFK-1746): it ends when
      // it returns, holding nothing for a next turn.
      ["other", async () => {
        if (!(await this.endsOnVerdict())) return;
        await this.session.record("session_ended", { by: "finished", verified: true });
        this.session.endAfterTurn();
      }],
      // And afk's go-ahead check (AFK-10942): one turn, its answer or its
      // pass-on made or not; what it left out with it passes on as it ends.
      ["other", async () => {
        if (!isCheck(await this.session.identity())) return;
        await this.session.record("session_ended", { by: "finished", checked: true });
        this.session.endAfterTurn();
      }],
      // And a Do whose todo holds a wait or a rest (AFK-4483): `wait_for`,
      // `rest_until` and a Do's `land` end it through `finish`, which marks
      // only the server that served the call, so a runner another server
      // adopted during that turn reaches its end unmarked. A person's words
      // and every revive clear the wait, so one standing now is its own, bar
      // its own landing or Verify, which a revive for answers leaves (AFK-12863).
      ["todo", async () => (await this.holdsTodoWait()) && this.session.endAfterTurn()],
    ];
    // Finishing before any of them: a tool call set it (`rest_until`,
    // `wait_for`, a park on needs, `close_todo`, `end_session`), read off the todo.
    let cause: RestCause["kind"] = this.session.finishing ? "todo" : "other";
    // Their `endAfterTurn` leaves the input open: the arm below closes it,
    // or compacts first (AFK-5687).
    this.session.endingTurn = true;
    try {
      for (const [kind, check] of atTurnEnd) {
        if (this.session.finishing) break;
        await check();
        if (this.session.finishing) cause = kind;
      }
    } finally {
      this.session.endingTurn = false;
    }
    // After the parks, which read whether the user was in the turn
    // that just ended: the next is theirs only if their act covers it.
    this.session.presence.turnEnded();
    if (this.session.finishing) {
      // No settle on this arm: the session is over, so there is no turn
      // it could start that would want the classification cancelled.
      // The stream is about to close under the call, and that costs
      // nothing — the classifier is its own CLI spawn, and the `rest`
      // event is an INSERT that does not care that the row now says
      // `ended`. The verdict simply lands a few seconds behind it.
      //
      // It is classified at all because a session declaring itself
      // finished is exactly where the self-report is least trustworthy:
      // every "declared finished, classified needs_you" case AFK-260
      // read by hand was a session ending itself with an ask still
      // open. Those rows are what AFK-265 will be judged on.
      //
      // Except a rest on the clock (AFK-407), which asked to finish so
      // the platform could revive it at an hour: there is nothing to
      // judge, and a verdict would book a deliberate rest as a stall.
      //
      // The compaction before a rest (AFK-5687) is a turn of its own, whose
      // result lands here too: it is no rest to judge, and its own end
      // closes the input.
      if (this.session.restCompaction) return;
      // Before its verdict, which the turn it takes on the word reads instead (AFK-10898).
      if (await this.holdsForLoss()) return;
      if (!turn.restUntil) await this.classifyRestLater(turn, 0);
      // A Do with a large context resting long compacts first, while its
      // cache is warm, and closes its input once that ends.
      if (await this.session.compactBeforeRest(cause, async () => this.session.closeInputToFinish())) return;
      // A session that asked to finish goes now: the turn it asked in is
      // over, so its sign-off has been streamed and persisted.
      this.session.closeInputToFinish();
    } else {
      if (limited) {
        await this.carryRest(turn, { state: "waiting", line: limited.line }, { read: false }, { startedBy: LIMITED_EVENT });
        // Its Mac leases go back while the window holds it (AFK-2072), as
        // a Do's do with its process: nobody waits hours behind a session
        // that cannot run.
        await this.session.giveBackMacsWhileLimited();
      } else {
        await this.settleTurn(turn);
      }
      // Wordless where it said nothing and rests on what such a turn rests
      // on, or on nothing yet, as a turn the CLI started for itself does
      // until its waker is read: not a compaction carrying a judged rest.
      const rest = this.rest;
      await this.atRest.settled(!limited && !turn.text && (!rest || (rest.state === "stalled" && rest.line === WORDLESS_LINE)));
      // A Verify left with no verdict ends a grace on (AFK-11200), and a
      // driver left with its run live, signed out first (AFK-11406).
      await this.armVerifyIdle();
      await this.armDriverIdle();
      // Last, so the turn is settled before what waited opens the next;
      // a session parked above is finishing, and hands it on as it ends.
      if (!this.session.finishing) this.flushTurnEnd();
    }
  }

  /**
   * A turn has ended on a session that is staying: decide whether it is
   * judged at all, and by which question (AFK-457).
   *
   * **Only a turn the user started, or the session's own work, decides
   * whether a session needs the user.** Before this every turn-end was
   * judged, and the prompt told the classifier that a turn nothing typed
   * into had been started by the session itself — false for the 214 routed
   * rests and 230 peer-woken rests that made most of a week's pushes, and
   * the rubric's lean toward `needs_you` did the rest. AFK-454's plan has the
   * numbers; the three arms are its table:
   *
   * - **Traffic between sessions** — routed questions, a work review — is
   *   not judged. The standing state is carried the moment the turn ends, no
   *   classifier is called and no turn-end push is scheduled. Whatever the
   *   session forwards reaches the user as the asking Do's card, and nowhere
   *   else. With nothing standing it reads as waiting on the session it
   *   serves.
   * - **Another session's message** is judged only for what it adds: the
   *   standing state is carried at once, and `classifyPeerLater` asks whether
   *   the turn put something new to the user. With nothing standing — the
   *   last turn's judgement was cancelled by this one, or failed — there is
   *   no told state to protect, so it is judged as any turn is, with the
   *   sender named (AFK-454's answer on this todo).
   * - **Everything else** — the user's words, the user's act delivered as a
   *   platform message, the session's own work — is judged exactly as before.
   *
   * A turn the CLI started for itself is the one case afk cannot see from
   * its own side, so the CLI transcript is read to tell a peer's message
   * from the session's own work. It answers in milliseconds; a turn that
   * begins meanwhile has moved the session on, and this one is dropped.
   */
  private async settleTurn(turn: TurnRecord) {
    // A turn that stored a card for the user has said what it waits on
    // (AFK-588): the card counts once, in `asks`, and the verdict is not
    // asked to say it again.
    if (turn.storedCard) {
      await this.carryRest(turn, { state: "waiting", line: STORED_CARD_LINE }, { read: false }, { startedBy: "questions_deferred" });
      return;
    }
    const standing = this.standing;
    const starter = turn.starter;
    // Whether the user was in the turn that just ended, before a carry puts
    // back the standing rest's (AFK-998).
    const ownUsers = this.session.presence.lastTurnUsers;
    if (starter?.kind === "routed") {
      // A work review that revived an ended session (AFK-1088): it was ended
      // with nothing standing, and the review has it bring the user anything
      // left on a card of its own, so it is finished again and held as one.
      // Carrying `waiting` here left seven explorations up for days.
      const unstood: SessionRest = starter.revived
        ? { state: "finished", line: REVIEWED_LINE, read: false }
        : { state: "waiting", line: starter.line, read: false };
      const { read, readBy, ...verdict } = standing ?? unstood;
      await this.carryRest(turn, verdict, { read, readBy }, { startedBy: starter.event }, !!standing);
      return;
    }
    // A peer's message afk's relay delivered (AFK-961) is the peer's turn,
    // as one the CLI delivered is once its transcript names the sender.
    if (starter?.peer) {
      await this.settlePeerTurn(turn, standing, starter.peer, ownUsers);
      return;
    }
    const cli = this.session.cliSessionId;
    const cwd = this.session.spec?.cwd;
    if (starter || !cli || !cwd) {
      await this.judgeTurn(turn);
      return;
    }
    const began = this.turnBegan;
    const seq = this.session.turnsBegun;
    const woken = this.session.woken?.seq === seq ? this.session.woken : null;
    void this.session.wakerFn(cli, cwd, began)
      .catch(() => null)
      .then(async (waker) => {
        // Read again here rather than trusting the read at `init`, which
        // came milliseconds after the wake: where the two differ, this one
        // is the later word, and the transcript's marker is corrected.
        // Not awaited: the reading at `init` may still be re-reading, and the
        // verdict does not wait on the marker.
        if (woken) {
          void woken.waker.then(async (first) => {
            if (JSON.stringify(first) !== JSON.stringify(waker)) await this.session.record("turn_woken", wokenPayload(woken.turn, waker));
          });
        }
        if (this.session.turnsBegun !== seq || this.status !== "idle") return;
        await this.settlePeerTurn(turn, standing, peerOf(waker), ownUsers);
      });
  }

  /** A turn judged as every turn was before AFK-457: the full rubric, and the turn-end push. */
  private async judgeTurn(turn: TurnRecord, peer?: PeerMessage) {
    await this.classifyRestLater(turn, REST_SETTLE_MS, peer);
    // Every other turn has come to rest on a human, exactly as a
    // permission prompt does — nothing moves until you speak. A
    // session that asked its question in prose stops here and nowhere
    // else, so without this it waits in silence. The predicate is
    // re-asked when the grace period is up, so a reply at your desk
    // puts the session back to `running` and the buzz is never sent.
    notifySessionWaiting(
      this.id,
      // Only in a turn the user started (AFK-686): outside one, a session
      // that needs you is an Inbox item, and pushes as one.
      () => this.restWarrant(),
      // Read when the grace is up, not now: the classifier is still
      // out at this point and the whole question is whether it has
      // landed by then. p90 is 16s against a 20s grace, so most
      // pushes carry a verdict and the slow tail reads as it always
      // has. It decides the words *and* whether to buzz at all — a
      // `waiting` session is the one AFK-247 buzzed about for eight
      // minutes while its own sweep ran.
      () => this.rest,
    );
  }

  /**
   * What the `rest` record carries beside the verdict, whichever way it was
   * reached: the facts the rubric could not see, which the replay scores.
   */
  private async restRecord(turn: TurnRecord, tasks: BackgroundTask[]) {
    return {
      endSession: turn.endSession,
      todoOpen: await todoStillOpen(this.id),
      // Beside the todo's own state rather than folded into it, so the
      // record says *why* a guard that could have fired did not: the raw
      // fact, and the one carve-out that is not already visible from
      // `endSession` (AFK-292).
      wokenByRoute: this.session.wokenByRoute,
      // Beside the verdict for the same reason as `todoOpen`: the record
      // has to say why a guard that could have fired did not (AFK-296).
      holdingFinding: await holdsTakenFinding(this.id, QUESTIONS_TOOL),
      // Why `guardStagedQuestions` did or did not fire (AFK-706).
      stagedQuestions: await this.restStagedQuestions(),
      // Why `guard` believed a `waiting` with no task live (AFK-508, AFK-9961).
      namedWake: await this.restNamedWake(),
      reportsBack: await this.restReportsBack(),
      // Why `guardAnswered` did or did not fire (AFK-9961).
      answered: this.atRest.state.answered ?? false,
      // Why `guardHandedOver` did or did not fire (AFK-1590).
      handedOver: turn.handedOver,
      // Why `guardOwnWord` did or did not fire (AFK-7135).
      usersTurn: this.session.presence.lastTurnUsers,
      realTasks: tasks.filter((t) => !isAmbient(t)).length,
      ambientTasks: tasks.filter(isAmbient).length,
    };
  }

  /**
   * Leave the session standing where it was when the turn began (AFK-457),
   * the moment the turn ends, so no "no verdict yet" window rings the bell.
   *
   * The `rest` event is still written — the carried state, marked `carried`,
   * naming what started the turn — so a replay, and AFK-291's scoring, can
   * tell a carried rest from a judged one. What a rest arms is re-armed on
   * the carried state, because the turn's beginning cancelled it: a carried
   * `finished` is held and then ended as it was before the turn, and a Do's
   * carried demoted `finished` is nudged. Nothing is pushed: the session told
   * the user where it stood when it first got there.
   *
   * **A rest that stands on the one before it** (`stands`: a peer's message
   * or a routed question carrying the standing state) is that rest, not a
   * new one (AFK-998). It keeps whose turn it came from, so a conversation
   * the user is in stays Explorations' and is not nudged, and it keeps an
   * ask nudge already answered on it, so carrying it never nudges again.
   * A stored card's rest is a new one, said in this turn.
   */
  private async carryRest(
    turn: TurnRecord,
    verdict: RestVerdict,
    read: Pick<SessionRest, "read" | "readBy">,
    how: { startedBy: string; from?: string },
    stands = false,
  ) {
    // Back where the session stood when the turn began (AFK-998): the
    // user's turn if the standing rest was theirs.
    if (stands) this.session.presence.carry(this.standingUsers);
    this.atRest.land(verdict, read);
    await this.session.record("rest", {
      ...verdict,
      carried: true,
      ...how,
      ...await this.restRecord(turn, this.session.liveTasks),
      ms: 0,
    });
    this.atRest.noteRead();
    await this.atRest.rested({
      how: "carried",
      verdict,
      // And the ask nudge answered if it had been: the peer arm carries
      // only once the CLI transcript has named the sender, after the ask
      // nudge has armed on the turn's own reading, which this undoes.
      ...(stands ? { stands: { answered: this.standingAnswered } } : {}),
      // A stored card's `waiting` is on the user, who already has the card.
      storedCard: isStoredCardLine(verdict.line),
      doTodo: (await sessionKind(this.id)) === "do/todo",
      endsOnFinish: verdict.state === "finished" && (await endsOnFinish(this.id)),
    });
  }

  /**
   * A turn another session's message may have started: judged as any turn
   * where no peer started it or nothing stood, and otherwise carried where it
   * stood while the peer's turn is asked about (AFK-457).
   */
  private async settlePeerTurn(
    turn: TurnRecord,
    standing: SessionRest | null,
    peer: PeerMessage | null,
    ownUsers: boolean,
  ) {
    // An unjudged rest (AFK-10855) told nobody anything, so it stands for nothing;
    // nor does a wordless stall (AFK-13478), which read "ended before it said
    // anything" over a Do that had. A turn that again said nothing rests so again.
    const stood = standing?.line === UNJUDGED_LINE || standing?.line === WORDLESS_LINE ? null : standing;
    if (!peer || !stood) {
      await this.judgeTurn(turn, peer ?? undefined);
      return;
    }
    const { read, readBy, ...verdict } = stood;
    await this.carryRest(turn, verdict, { read, readBy }, { startedBy: "peer", from: peer.from }, true);
    this.classifyPeerLater(turn, verdict, peer, ownUsers);
  }

  /**
   * The account a turn's verdict is asked on: the session's own, whatever
   * its engine (AFK-7009), as a Kiro session's verdict runs on its Kiro.
   */
  private async verdictAccount(): Promise<Account | null | undefined> {
    return this.session.account;
  }

  /** What a rest verdict's call cost, onto the spend ledger (AFK-319), against the account it ran on. */
  private chargeVerdict(on: Account | null | undefined) {
    return async (cost: ClassifierCost) => {
      await recordClassifierSpend({
        classifier: "rest-verdict",
        model: cost.model,
        productId: await this.session.productId(),
        accountId: on?.id ?? (await this.session.accountId()),
        cumUsd: cost.cumUsd,
        modelUsage: cost.modelUsage,
      });
    };
  }

  /**
   * Ask whether a turn another session's message started put something new
   * to the user (AFK-457), after the same settle as any turn-end. The
   * standing state is already carried; a yes replaces it with `needs_you`
   * and pushes, and anything else — no, no answer, a failure — leaves it.
   *
   * The push is scheduled only once the answer is in, rather than at the
   * turn's end as `judgeTurn` does: a push scheduled then would read the
   * carried state at its grace and re-send an ask the user already had,
   * which is what 67 of last week's peer-woken rests did.
   *
   * A yes is a new rest, in a turn the user did not start however the
   * standing one was reached (AFK-998): `ownUsers` is whether they were in
   * this one, and the ask nudge is armed on it afresh (AFK-803's AFK-426).
   */
  private classifyPeerLater(turn: TurnRecord, standing: RestVerdict, peer: PeerMessage, ownUsers: boolean) {
    // Said nothing, so it put nothing to anybody.
    if (!turn.text) return;
    const tasks = this.session.liveTasks;
    const at = Date.now();
    const fire = () => {
      void (async () => {
        const on = await this.verdictAccount();
        const verdict = on === undefined ? null : await classifyPeerTurn(
          { kind: await sessionKind(this.id), user: "", tools: turn.tools, tasks, text: turn.text, peer },
          standing,
          REST_MODEL,
          PEER_RUBRIC,
          this.chargeVerdict(on),
          on,
          await verdictFor(this.id),
        );
        if (!verdict) return;
        if (this.status !== "idle") return;
        this.atRest.land(verdict);
        this.session.presence.rejudge(ownUsers);
        await this.session.record("rest", {
          ...verdict,
          startedBy: "peer",
          from: peer.from,
          ...await this.restRecord(turn, tasks),
          ms: Date.now() - at,
        });
        this.atRest.noteRead();
        await this.atRest.rested({ how: "peer", verdict, doTodo: false, endsOnFinish: false });
        notifySessionWaiting(
          this.id,
          () => this.restWarrant(),
          () => this.rest,
        );
      })();
    };
    this.atRest.settle(fire, REST_SETTLE_MS);
  }

  /**
   * A role's or an exploration's turn whose verdict answered nothing rests
   * `stalled` on `UNJUDGED_LINE` (AFK-10855), as a wordless turn's does:
   * with no rest, the idle hold never ended it, and its pod stayed up for
   * hours. Only while it is still idle on that turn (`seq`, the turns begun
   * when it was asked), not finishing, and with no rest landed since.
   */
  private async restUnjudged(turn: TurnRecord, seq: number) {
    if (!idlesOn(await this.session.identity())) return;
    if (this.status !== "idle" || this.session.finishing) return;
    if (this.session.turnsBegun !== seq || this.rest) return;
    await this.carryRest(turn, { state: "stalled", line: UNJUDGED_LINE }, { read: false }, { startedBy: "unjudged" });
  }

  /**
   * Ask why this turn ended, after a settle the next turn may cancel, and
   * record the answer (AFK-267).
   *
   * Fire and forget, like `classifyLater`: nothing awaits it, no surface's
   * response waits on a CLI spawn, and a failure is silence — `classifyRest`
   * answers null for every kind of it, and null means `needs_you`, which is
   * what every turn-end already reads as.
   *
   * **What the event carries beside the verdict** is the record the replay
   * harness scores: what the turn declared, what the todo's state was, what
   * was running, and how long the call took. It is written whatever becomes
   * of the session, and it is written with the *guarded* verdict, so a row
   * with `said` on it shows a guard firing rather than hiding it inside a
   * corrected answer.
   */
  private async classifyRestLater(turn: TurnRecord, settle: number, peer?: PeerMessage) {
    // Nothing to read is nothing to judge: a turn that said not one word is
    // a dead start or an interrupt, and the classifier would be guessing from
    // the tool list alone. It reads `needs_you` today and keeps doing so.
    //
    // Except a role's or an exploration's (AFK-9176), which the idle hold and
    // a replace end only on a rest of their own: with none, it held its role
    // off every wake until a person ended it. It rests `stalled`, carried,
    // which both read. A turn that compacted said nothing either, so it
    // stands on the rest it began on, where it had one: a deck's
    // compaction, asked for first as for any turn with nothing to judge,
    // would otherwise take that `stalled` rest away again. Where it began
    // on none, as a process's first turn does, it rests `stalled` too
    // (AFK-9269), since with no rest nothing would end it.
    //
    // And a Do's (AFK-9959): with no rest it read as asking, so the ask
    // nudge started another turn, which failed without a word again, for
    // hours. Resting `stalled`, it is never nudged, and the park ends it
    // `FINISH_HOLD_MS` after the first such rest (`wordlessSince`).
    if (!turn.text) {
      if (!this.session.finishing && (await this.restsWordless())) {
        if (turn.compacted && this.standing) {
          const { read, readBy, ...verdict } = this.standing;
          await this.carryRest(turn, verdict, { read, readBy }, { startedBy: "compacted" }, true);
          return;
        }
        await this.session.compactFinishedAssembly();
        await this.carryRest(turn, { state: "stalled", line: WORDLESS_LINE }, { read: false }, { startedBy: "wordless" });
        return;
      }
      await this.session.compactFinishedAssembly();
      return;
    }
    const tasks = this.session.liveTasks;
    const at = Date.now();
    const seq = this.session.turnsBegun;
    const fire = () => {
      void (async () => {
        const kind = await sessionKind(this.id);
        const on = await this.verdictAccount();
        const judged = on === undefined ? null : await classifyRest(
          {
            kind,
            user: turn.user,
            ...(turn.speaker ? { speaker: turn.speaker } : {}),
            peer,
            tools: turn.tools,
            tasks,
            text: turn.text,
            todoOpen: await this.restTodoOpen(),
            holdingFinding: await this.restHoldingFinding(),
            stagedQuestions: await this.restStagedQuestions(),
            namedWake: await this.restNamedWake(),
            reportsBack: await this.restReportsBack(),
            answered: this.atRest.state.answered ?? false,
            handedOver: turn.handedOver,
            usersTurn: this.session.presence.lastTurnUsers,
            ...(turn.scripted ? { scripted: turn.scripted } : {}),
          },
          REST_MODEL,
          REST_RUBRIC,
          // What asking cost, onto the spend ledger (AFK-319). Fires whatever
          // the verdict turns out to be, including none at all — the CLI ran
          // either way — and before the two guards below, which change the
          // answer and not the bill.
          this.chargeVerdict(on),
          // On the account the session itself runs on (AFK-428), where that runs Claude Code (AFK-6738).
          on,
          await verdictFor(this.id),
        );
        // A `waiting` rest carries the end its message named (AFK-14267), which the ceiling counts past.
        const verdict = withStatedEnd(judged, { kind, text: turn.text }, at);
        if (!verdict) {
          // No verdict to drop, so a deck `finish_assembly` settled compacts
          // now, as it would on one (AFK-482).
          await this.session.compactFinishedAssembly();
          await this.restUnjudged(turn, seq);
          return;
        }
        // A turn that began while the call was out has already cleared the
        // last verdict, and this one is about a rest that is over.
        if (
          this.status === "running" ||
          this.status === "awaiting_permission" ||
          this.status === "compacting"
        ) {
          return;
        }
        // Anyone watching when it lands has read it — the same test the push
        // applies at the end of its grace, so the card and the phone cannot
        // disagree about the same session (AFK-266).
        this.atRest.land(verdict);
        await this.session.record("rest", {
          ...verdict,
          // Named on the record only where it was a peer (AFK-457): every
          // other judged rest reads exactly as it did before.
          ...(peer ? { startedBy: "peer", from: peer.from } : {}),
          ...await this.restRecord(turn, tasks),
          ms: Date.now() - at,
        });
        this.atRest.noteRead();
        // An assembly's first rest settles its deck (AFK-382): assembled
        // only on a finished verdict with a slide on it, failed otherwise,
        // and the push goes if the hour has come. A no-op for every session
        // assembling nothing, and for every rest after the first.
        const settled = await settleAssemblyOnRest(this.id, verdict.state);
        if (settled) {
          void announceDemo(settled.productId).catch((e) =>
            log.error("session-manager", "the demo push failed", e),
          );
          // Assembled, it presents next from a compacted context (AFK-478).
          await compactAssembler(settled);
        } else {
          await this.session.compactFinishedAssembly();
        }
        // What the rest arms (AFK-265, AFK-569, AFK-432). After the event,
        // so the shadow record holds the verdict whatever becomes of the
        // session. The ceiling arms on the guarded verdict. A Do's own
        // `finished` read, demoted by `guardFinished` rather than
        // `guardHoldingFinding`, leaves the same `said: "finished"` shape
        // behind, so `kind` is what tells them apart, the same way the two
        // guards themselves are disjoint by kind.
        await this.atRest.rested({
          how: "judged",
          verdict,
          doTodo: kind === "do/todo",
          endsOnFinish: verdict.state === "finished" && (await endsOnFinish(this.id)),
        });
      })();
    };
    if (settle <= 0) {
      fire();
      return;
    }
    this.atRest.settle(fire, settle);
  }
}
