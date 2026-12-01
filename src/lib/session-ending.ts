import type { Actor } from "./domain/jobs";
import { isLiveStatus, isRetiredMode, isRoleJob } from "./domain/sessions";
import type { Todo } from "./domain/todos";
import type { LiveSessionFace, LiveSessionInternals, TakeWhy } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { claimSession, reap, watch } from "./process-tree";
import { RunnerLink } from "./runner-link";
import type { SessionAsking } from "./session-asking";
import { originRef } from "./session-rows";
import type { SessionRunner } from "./session-runner";
import type { SessionSpec } from "./session-spec";
import { currentDeckForProduct, failAssembly, holdCurrentDeck, holdCurrentDeckIfAttended, settleAssemblyBySlides } from "./store/bound/decks";
import { openDeferredQuestionsOfSession, heldQuestionsOfSession, withdrawDeferredQuestion } from "./store/bound/deferred-questions";
import { getSession } from "./store/bound/sessions";

/**
 * How long a hand-ended session waits for the CLI to acknowledge the
 * interrupt before its process is taken anyway. Long enough for a healthy
 * CLI to stop cleanly, short enough that a wedged one still clears within a
 * press.
 */
const REAP_INTERRUPT_MS = 2000;

/**
 * Ending a live session (AFK-5226): a person's End, a session finishing
 * after its turn, a todo closed under it, an interrupt, and the take of a
 * process that outlives its input. Composed by each `LiveSession` as
 * `ending`, it reaches the session through `LiveSessionFace` and what the
 * session keeps to itself, and holds the state only ending reads.
 */
export class SessionEnding {
  /** A human ended it: the stream closing under us is the reap we asked for. */
  endedByHand = false;
  /**
   * The turn afk last interrupted (AFK-1497): a person's Stop or End, a
   * cell's pause `now`, a reap. A cancel in that turn is afk's own doing,
   * whatever text Claude Code gave it, so it is never corrected.
   */
  interruptedTurn = -1;
  private taking: Promise<void> | null = null;

  constructor(
    private readonly session: LiveSessionFace,
    private readonly internals: LiveSessionInternals<SessionSpec>,
    private readonly asking: SessionAsking,
    private readonly runner: SessionRunner,
    private readonly finishGraceMs: number,
    readonly takeWaitMs: number,
  ) {}

  async interrupt() {
    this.interruptedTurn = this.session.turnsBegun;
    try {
      await this.asking.cancelPendingAsk();
    } finally {
      // The turn is stopped even where the decline could not be written (AFK-817).
      await this.runner.q?.interrupt();
    }
  }

  /**
   * Take down what the session left running.
   *
   * The CLI reaps the background tasks it knows about, and this is for what
   * it does not: a `nohup … &`, a script that daemonises, anything that put
   * itself in a group of its own and then outlived the shell that started it.
   * AFK-113 found six of those still up three and a half days after the
   * session ended, one of them holding a port.
   *
   * A session that left nothing behind reaps nothing and says nothing, so the
   * line appearing at all is the news that something escaped.
   */
  async reapProcesses() {
    // A session in a runner had its processes reaped there, said with its
    // end. Only a runner that died without one leaves anything for here: what
    // is still sitting in the session's own directories (AFK-659), its
    // scratch named by afk's id and the CLI's by its own (AFK-2769). A session
    // in a cell is its Sandbox's to clear, and a scripted one started nothing.
    if (!(this.runner.q instanceof RunnerLink)) return;
    const link = this.runner.q;
    let reaped = link.reaped;
    if (link.died && !link.pull && link.pid) {
      const leftover = watch(link.pid, this.internals.spec()?.name ?? this.session.id);
      claimSession(leftover, { sessionId: this.session.id, cliSessionId: this.session.cliSessionId });
      reaped = await reap(leftover);
    }
    if (reaped.length > 0) await this.internals.emit("reaped", { processes: reaped });
  }

  end() {
    this.runner.cancelApiRetry();
    this.closeInputToFinish();
  }

  /**
   * Ended by a human — the End control in the session chrome.
   *
   * The opposite of `endAfterTurn`, which is a session asking on its own
   * behalf and can afford to wait for the turn it asked in. Nobody pressing
   * this is asking the session's permission, so the ending is recorded
   * first and the process reaped afterwards: a CLI wedged past answering
   * another control request still leaves the bell and releases its todo,
   * which is the whole reason the control exists.
   *
   * Reaping is what makes it more than a status change. Ending the prompt
   * stream asks a cooperating CLI to exit; `close()` takes the process from
   * one that won't — and only the process going makes the session leave the
   * `ListAgents` its peers read, where an abandoned one goes on answering
   * from context that stopped being true hours ago.
   *
   * Not destructive: the transcript and the recorded CLI session id both
   * stay, so `resume()` spawns a fresh process on the same conversation.
   */
  /** `by` is the person who pressed End (AFK-1036), recorded beside the event's `by: "you"`. */
  /** `killSwitch` is the kill switch's stop (AFK-1062): recorded as its, and nothing it asked is withdrawn, since it comes back at release. */
  /** `byMachine` is an End no person pressed (AFK-12520): a driver's, through the session's End route, which is no one's attendance. */
  async endByHand(opts: { replacing?: boolean; by?: Actor | null; killSwitch?: boolean; byMachine?: boolean } = {}) {
    if (this.endedByHand) return;
    this.endedByHand = true;
    // Not live from this moment, in memory, though the row says so only at
    // `setStatus("ended")` below (AFK-654). What runs before it is many store
    // round trips on Postgres, and a delivery that found this session live in
    // that window would send into a queue about to close and mark the
    // answers told. `setStatus` keeps it there.
    this.session.status = "ended";
    this.session.settleStart({ up: false, ended: true });
    // A start still waiting in its cell ends here (AFK-7395), a replace's and the kill switch's too:
    // its pod's wait for room renews its own boot, which would hold the pod for hours.
    this.runner.endStart();
    const endedSession = await getSession(this.session.id);
    await this.holdDeckAtEnd(endedSession, opts);
    // Recorded before the reap and unconditionally: that a human pressed it
    // is true whether or not anything downstream cooperates.
    // A replace is the platform's, not a person's End (AFK-1040): its own
    // `by`, so nothing reads the role's next wake as someone stopping it.
    // A compaction before a rest (AFK-5687) is stopped by the End, and says by whom.
    if (this.session.compactingBeforeRest) {
      this.session.finishing = false;
      await this.session.endRestCompaction("stopped", opts.by ?? null).catch((e) => log.error("session-manager", `could not record session ${this.session.id}'s compaction stopped by its End`, e));
    }
    await this.internals.emit(
      "session_ended",
      opts.replacing ? { by: "replaced" } : { by: opts.killSwitch ? "kill_switch" : "you", ...(opts.by ? { byPerson: opts.by } : {}) },
    );
    // An exploration's or a hand-run pass's questions out with the sitting
    // (AFK-530) have nobody left to hear their answers: no restart reads
    // them, as a Do's todo would, so their slides come off rather than ask
    // for nothing. A standing role's stay (AFK-1018): the role answers as
    // the role, so their answers reach a live or fresh session of it
    // (`deliverOriginAnswers`). And a replace is nobody's stop, so it never
    // withdraws.
    if (!opts.replacing && !opts.killSwitch && !isRoleJob(endedSession?.job)) {
      for (const q of await openDeferredQuestionsOfSession(this.session.id)) {
        if (q.todoId === null) await withdrawDeferredQuestion(q.id, "the user ended the session that asked it");
      }
      // And what it held for a role through afk-tool (AFK-7627), so the
      // role doesn't spend a turn answering nobody.
      for (const q of await heldQuestionsOfSession(this.session.id)) {
        await withdrawDeferredQuestion(q.id, "the user ended the session that asked it");
      }
    }
    // A tool call frozen on an answer that is never coming. The promise the
    // SDK is parked on dies with the process; dropping the reference is what
    // stops any other surface trying to answer it in the meantime. An
    // ask_questions call is parked in THIS process, so it is resolved rather
    // than dropped — see `cancelPendingAsk`.
    await this.asking.cancelPendingAsk().catch((e) => log.error("session-manager", `could not record session ${this.session.id}'s card as declined`, e));
    await this.session.card.retire("gone").catch((e) => log.error("session-manager", `could not retire session ${this.session.id}'s open card`, e));
    // Same for a retry counting down towards a process about to be reaped.
    this.runner.cancelApiRetry();
    await this.session.setStatus("ended");
    // Best effort, in the order that gives a cooperating CLI its chance
    // first: stop the turn, end its input, then take the process.
    //
    // The interrupt is raced rather than awaited, because the session this
    // exists for is precisely the one that no longer answers control
    // requests — waiting on it would strand the process the race is meant
    // to reap. A non-promise (no query yet) settles the race immediately.
    this.interruptedTurn = this.session.turnsBegun;
    await Promise.race([
      this.runner.q?.interrupt().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, REAP_INTERRUPT_MS)),
    ]);
    this.session.inputQueue.close();
    try {
      this.runner.q?.close();
    } catch {
      // Already gone, or never spawned. Either way there is nothing to reap.
    }
  }

  /**
   * The deck a product manager's End holds (AFK-380, AFK-382, AFK-12520),
   * split from {@link endByHand}, which calls it with the ended session's row.
   */
  private async holdDeckAtEnd(endedSession: Awaited<ReturnType<typeof getSession>>, opts: { replacing?: boolean; killSwitch?: boolean; byMachine?: boolean }): Promise<void> {
    // A sitting the user ends by hand has been held (AFK-380, AFK-372's
    // *Sittings*): attendance, not completion, is the gate — a deck this
    // stamps may still carry an unanswered slide, which `createDeck` carries
    // into the next one. A no-op for every other job, and for a product
    // manager with no current deck at all.
    //
    // Two exceptions (AFK-382). An assembly ended before it settled was no
    // sitting: its deck fails instead, and the push says so. And the next
    // assembly replacing this session (`wakeRole`'s `replaceIfLive`) holds
    // the deck only where a slide on it was answered, since a replacement
    // is nobody's attendance — a deck nobody sat stays unheld, and the
    // assembly replacing it catches up on the readying it never got. An End
    // no person pressed is nobody's attendance either (AFK-12520): a held
    // deck opens `place_epic`'s gate, so a driver's End never stands in for
    // a person seeing the roadmap.
    if (endedSession?.job === "product_manager") {
      const deck = await currentDeckForProduct(endedSession.attachId);
      if (deck?.assemblySessionId === this.session.id && !deck.assembledAt && !deck.assemblyFailedAt) {
        // One the user stepped into (AFK-448) keeps what it built: ready
        // with a slide, failed without, and held only where they answered
        // one — asking where the demo is was not sitting it.
        if (deck.joinedAt) {
          await settleAssemblyBySlides(deck.id);
          await holdCurrentDeckIfAttended(endedSession.attachId);
        } else {
          await failAssembly(deck.id, "its session was ended before the deck was ready");
        }
      } else {
        await holdOnEnd(endedSession.attachId, opts);
      }
    }
  }

  /**
   * Finish after the turn that asked — how a session ends *itself*.
   *
   * `end()` closes the prompt stream the moment it is called, which is right
   * when the platform is taking a session away from work it no longer owns
   * (a task moving out from under it). It is wrong for a session asking on
   * its own behalf: the ask arrives from a tool call, mid-turn, with the
   * closing summary still unwritten — and a CLI whose prompt stream has
   * already ended may never write it. Waiting for the turn's `result` costs
   * nothing and guarantees the sign-off lands.
   *
   * Idle is the exception rather than a special case: with no turn running
   * there is no result coming, so the close has to be now or never.
   *
   * That exception is only safe because the status is honest about when a
   * turn is running, and it is only honest because `pump` moves an `idle`
   * session to `running` on the CLI's `init` — a turn the CLI started for
   * itself never passes through `send`. AFK-131 is what this branch does when
   * that is not true: it fires from inside the tool call that asked, takes
   * the MCP channel down with the prompt stream, and the session loses both
   * its answer and its sign-off. Neither branch below is reachable from
   * production now — both callers are tool calls, so both are mid-turn by
   * definition — and they are kept as the insurance they were written to be.
   */
  endAfterTurn() {
    this.session.finishing = true;
    // Asked from a turn's end (AFK-5687), which closes the input itself.
    if (this.session.endingTurn) return;
    // `retrying` is the second shape of "no result is coming" and needs the
    // same immediate close. A session that asked to finish mid-outage would
    // otherwise sit `finishing` for four hours, holding a todo it has already
    // been released from — the failure the idle case was written to prevent,
    // arriving by the other door.
    if (this.session.status === "idle" || this.session.status === "retrying") {
      this.runner.cancelApiRetry();
      this.closeInputToFinish();
    }
  }

  /**
   * Close the input of a session on its way out, and take its process if it
   * outlives the close (AFK-2366). The CLI exits once its input ends, unless
   * something it started keeps it up: AFK-1621's background Bash loops,
   * two of them unbounded, kept its CLI up past its `rest_until`, so the Do
   * stayed live, read as needing you, and the sweep never revived it. Past
   * the grace its process is taken as End takes it, which ends what it left
   * running, and its stream's end runs `reapProcesses` as any end does.
   */
  closeInputToFinish(): void {
    this.session.inputQueue.close();
    if (this.session.lingerTimer) return;
    this.session.lingerTimer = setTimeout(() => {
      this.session.lingerTimer = null;
      void this.takeProcess("lingered").catch((e) => log.error("session-manager", `could not take session ${this.session.id}'s lingering process`, e));
    }, this.finishGraceMs);
    this.session.lingerTimer.unref?.();
  }

  /**
   * On its way out (AFK-2366): its input has closed and its process is still
   * up, not ended by hand. What a card reads past, and what a person's
   * message or Start takes before reviving it.
   */
  get leaving(): boolean {
    return this.session.inputQueue.isClosed && !this.endedByHand && isLiveStatus(this.session.status);
  }

  private async takeNow(why: TakeWhy): Promise<void> {
    await this.internals.emit("process_taken", { why });
    try {
      this.runner.q?.close();
    } catch {
      // Already gone.
    }
  }

  /**
   * Take the process of a session that is `leaving`, and wait up to
   * `waitMs` for its stream to end: `lingered` past its finish grace, or
   * `spoken` to by a person whose words revive it, or `account`: idle on an
   * account its client has moved off, to be revived on the new one
   * (AFK-2657). True once it has gone.
   */
  async takeProcess(why: TakeWhy, waitMs = this.takeWaitMs): Promise<boolean> {
    if (!this.leaving) return !isLiveStatus(this.session.status);
    // One taker (AFK-2366): the grace and a person's message can reach the
    // same process together, and the second waits on the first's take. Each
    // revive is a new LiveSession, so a timer of this one never reaches the
    // process a revive brought up.
    this.taking ??= this.takeNow(why);
    await this.taking;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      (this.runner.pumped ?? Promise.resolve()).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    return !isLiveStatus(this.session.status);
  }

  /**
   * Its todo was closed by someone else (AFK-804): a sibling Do, an
   * exploration, the todo pane, the bulk close, an ask's check. A Do whose
   * card has left Activity has nothing left to work on, and while it lives
   * it holds a Do slot nobody can see. So it ends as its own `close_todo`
   * ends it — after the turn, so one mid-landing is not cut off — and says
   * first who closed the todo, so the end reads as neither the user's End
   * nor a crash. A session already on its way out is left to go.
   */
  async endForClose(close: { ref: string; outcome: string | null; closedBy: string | null; closer: string }) {
    if (this.session.finishing || this.endedByHand || this.session.status === "ended" || this.session.status === "error") return;
    this.session.finishing = true;
    await this.internals.emit("session_ended", { by: "closed", todo: close.ref, outcome: close.outcome, closedBy: close.closedBy, closer: close.closer });
    this.endAfterTurn();
  }
}

/**
 * End the live Dos on a todo that has just been closed (AFK-804), whoever
 * closed it — every close reaches here through `store/bound/todo-writes.ts`. The Do that closed
 * its own todo is left out: its `close_todo` ends it already, as it always
 * has. Each live session knows its todo from birth (AFK-726), so a close
 * with no Do on it reads nothing.
 */
export async function endDosOnClosedTodo(todo: Pick<Todo, "id" | "ref" | "outcome">, closedBy: string | null): Promise<string[]> {
  const ending: LiveSessionFace[] = [];
  for (const s of [...liveSessions.live.values()]) {
    if (s.id === closedBy || !isLiveStatus(s.status)) continue;
    const known = await s.identity();
    if (known?.altitude !== "todo" || known.attachId !== todo.id || isRetiredMode(known.mode)) continue;
    ending.push(s);
  }
  if (ending.length === 0) return [];
  const closer =
    closedBy === "user" ? "you"
    : closedBy === "check" ? "its check"
    : closedBy === null ? "afk"
    : await (async () => {
        const record = await getSession(closedBy);
        return (await originRef(record)) ?? record?.title ?? "another session";
      })();
  for (const s of ending) await s.endForClose({ ref: todo.ref, outcome: todo.outcome, closedBy, closer });
  return ending.map((s) => s.id);
}

/** An End that is nobody's attendance, a replace's, the kill switch's or one no person pressed, holds a deck only where a slide on it was answered (AFK-382, AFK-12520). */
function holdOnEnd(productId: string, opts: { replacing?: boolean; killSwitch?: boolean; byMachine?: boolean }): Promise<void> {
  return opts.replacing || opts.killSwitch || opts.byMachine ? holdCurrentDeckIfAttended(productId) : holdCurrentDeck(productId);
}
