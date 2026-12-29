import { isRoleJob } from "./domain/sessions";
import type { KeptEnd, LiveSessionFace, PutOffEnd } from "./live-session-face";
import { log } from "./log";
import { WAITING_CEILING_MS } from "./rest-holds";
import { liveSubagents } from "./rest-verdict";

/** What the keep reads of its live session. */
type KeptSession = Pick<LiveSessionFace, "id" | "liveTasks" | "status" | "finishing" | "endedByHand" | "turnsBegun" | "identity" | "record">;

/**
 * A role's session kept up while a subagent or a workflow it launched in the
 * background is still running (AFK-15176). Its own ends — a route that woke
 * it letting go (`endIfReleased`), a scheduled pass's end on its stamp, the
 * finish hold — would close its input with the subagent in flight, and the
 * process taken a minute on as `lingered` took the subagent with it, so its
 * report never came. Put off, the end waits for the task's notification,
 * which starts the role's next turn, and that turn's end decides again.
 *
 * **The ceiling.** A subagent that never reports starts no turn, so each end
 * put off arms a timer at `WAITING_CEILING_MS` from the first end put off,
 * counted across the turns its notifications start while a subagent stays
 * live, afk's bound on believing a background task will report. When it
 * fires on a session still idle on the same turn, not finishing, and the end
 * still holds, the end runs, and the subagents go with the process. A turn
 * beginning clears the timer. In memory only: a server that adopts the
 * session starts a fresh hour.
 */
export class SubagentKeep {
  /** When the first end was put off, while a subagent has stayed live since. */
  private since: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly session: KeptSession,
    private readonly ceilingMs = WAITING_CEILING_MS,
  ) {}

  /**
   * Whether `off` is put off: a role's session with a subagent live, inside
   * the ceiling. Recorded as `subagents_kept`, or `subagents_cut` where the
   * ceiling has already passed and the end goes ahead.
   */
  async putsOff(off: PutOffEnd): Promise<boolean> {
    const live = liveSubagents(this.session.liveTasks).length;
    if (live === 0 || !isRoleJob((await this.session.identity())?.job)) {
      this.since = null;
      return false;
    }
    const now = Date.now();
    this.since ??= now;
    const due = this.since + this.ceilingMs;
    if (now >= due) {
      await this.cut(off.end, live);
      return false;
    }
    await this.session.record("subagents_kept", { end: off.end, subagents: live });
    this.arm(off, due - now);
    return true;
  }

  /** A turn began: the timer is cleared, and the turn's end decides again. */
  turnBegan(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A turn ended with no subagent live: the next end put off counts a fresh ceiling. */
  turnEnded(): void {
    if (liveSubagents(this.session.liveTasks).length === 0) this.since = null;
  }

  private arm(off: PutOffEnd, ms: number): void {
    this.turnBegan();
    const seq = this.session.turnsBegun;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fire(off, seq).catch((e) => log.error("session-manager", `could not end ${this.session.id} past its subagents' ceiling`, e));
    }, ms);
    this.timer.unref?.();
  }

  private idleOn(seq: number): boolean {
    const s = this.session;
    return s.status === "idle" && !s.finishing && !s.endedByHand && s.turnsBegun === seq;
  }

  private async fire(off: PutOffEnd, seq: number): Promise<void> {
    if (!this.idleOn(seq)) return;
    // Read again after the end's own read, since a turn may begin meanwhile.
    if (!(await off.holds()) || !this.idleOn(seq)) return;
    log.info("session-manager", `${this.session.id} kept its ${off.end} end for its subagents past the ceiling, so the end goes ahead`);
    await this.cut(off.end, liveSubagents(this.session.liveTasks).length);
    await off.run();
  }

  private async cut(end: KeptEnd, subagents: number): Promise<void> {
    await this.session.record("subagents_cut", { end, subagents, waitedMs: Date.now() - (this.since ?? Date.now()) });
    this.since = null;
  }
}
