import type { RestVerdict, SessionRest } from "./domain/sessions";
import { ceilingLead } from "./stated-end";
import {
  asksFirst,
  HOLDS,
  NO_HOLDS,
  step,
  type AskNudge,
  type Hold,
  type HoldEffect,
  type HoldEvent,
  type HoldState,
  type RestFacts,
} from "./rest-holds";

/** What a hold needs read beyond the session's own fields, which cost a query. */
export interface FactsNeeded {
  /** Whether its todo is open. */
  todo?: boolean;
  /** Whether it is a Do the park may act on. */
  parkable?: boolean;
  /** Whether it is a role's or an exploration's session at product altitude, which the idle hold ends (AFK-8246, AFK-8272), and which of the two (AFK-13839). */
  idles?: boolean;
  /** What of such a session's own holds it up, which the idle hold re-checks on firing (AFK-8246). */
  idleHeld?: boolean;
  /** Beside `idles`: read for an end to make room on its cell, which takes an exploration at client altitude too (AFK-14833). */
  room?: boolean;
}

/**
 * What `SessionAtRest` asks of its live session: the facts a hold checks,
 * who is watching, and the acts the holds' effects come to. Everything
 * here is the session's; the decisions are not.
 */
export interface RestPort {
  /** The session now, as the holds read it. Read its own fields after any await. */
  facts(need: FactsNeeded): Promise<RestFacts>;
  /** Browsers on it now, and the people they name (AFK-1132). */
  viewers(): number;
  here(): { id: string }[];
  /** Mark the reading read on the row (AFK-752): by everyone, or by these people. */
  markRead(all: boolean, people: string[]): void;
  /** Send a nudge's message into the session. */
  send(hold: "close_nudge" | "ask_nudge" | "no_wake" | "ceiling_told"): Promise<void>;
  /** End it, as the hold that fired says. */
  end(effect: Extract<HoldEffect, { type: "end" }>): Promise<void>;
  /** The ceiling has turned the verdict (AFK-569): say so, and push. */
  lifted(waitedMs: number): Promise<void>;
  /** An adopted ask nudge's time, spaced from the others an install adopts (AFK-998). */
  spaced(at: number): number;
  now(): number;
}

/**
 * A live session's rest (AFK-1107): its verdict, who has read it, and the
 * holds the rest arms, with their timers. The holds are decided by
 * `rest-holds.ts`'s `step` alone; this runs what it decides.
 *
 * The verdict is why the session stopped, once a classifier has said
 * (AFK-267): null while a turn is running, and again the moment the next
 * one begins, since a verdict describes a rest. The classifier calls stay
 * on `LiveSession`, which reports what they find here (`land`, then
 * `rested`). The durable record is the `rest` event, which a server
 * adopting an idle runner reads back (`restore`, AFK-752).
 *
 * Whether anybody has looked since the verdict landed (AFK-266) is set from
 * the viewers at the moment it lands, since someone watching a session sign
 * off has read it, and by the first viewer after. Only `finished` reads it:
 * a delivery that has been read is no longer news. Per person since
 * AFK-1132: `read` is a read by a viewer naming no person, which counts for
 * everyone, and `readBy` the people who have read it, so one addressee
 * opening the report leaves another's finished card and push in place.
 */
export class SessionAtRest {
  private current: RestVerdict | null = null;
  private read = false;
  private readBy = new Set<string>();
  private holds: HoldState = NO_HOLDS;
  private timers = new Map<Hold, { timer: ReturnType<typeof setTimeout> }>();
  /** The settle holding a classification that a turn beginning cancels. */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly port: RestPort) {}

  get verdict(): RestVerdict | null {
    return this.current;
  }

  /** Why this session stopped, as a surface reads it: the verdict with whether it has been read. */
  get rest(): SessionRest | null {
    if (!this.current) return null;
    const readBy = !this.read && this.readBy.size > 0 ? [...this.readBy] : undefined;
    return { ...this.current, read: this.read || readBy !== undefined, ...(readBy ? { readBy } : {}) };
  }

  /** Whether afk is still asking this session before listing it as asking you (AFK-803). */
  get asksFirst(): boolean {
    return asksFirst(this.holds);
  }

  get askNudge(): AskNudge {
    return this.holds.askNudge;
  }

  /** The holds as they stand, for a test or a replica to read. */
  get state(): HoldState {
    return this.holds;
  }

  /** Whether a hold is counting down. */
  armed(hold: Hold): boolean {
    return this.holds.due[hold] !== undefined;
  }

  /**
   * A turn begins: the verdict is gone, and so is the call still settling
   * towards one, and every hold. Every way a turn can begin passes through
   * `setStatus("running")`, which calls this, and so this is the whole of
   * the cancellation. `fresh` where a turn began from a rest or a start,
   * rather than going on after a card or a retry.
   */
  turnBegan(fresh: boolean): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.current = null;
    this.read = false;
    this.readBy = new Set();
    void this.apply({ type: "turnBegan", fresh });
  }

  /** Classify after a settle a turn beginning cancels; a second call replaces the first. */
  settle(fire: () => void, ms: number): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      fire();
    }, ms);
    this.settleTimer.unref?.();
  }

  /**
   * A verdict lands: who has read it is everyone watching now, by person,
   * and a carried rest's own readers besides; a viewer naming no person
   * reads it for everyone. The caller writes the `rest` event next, then
   * calls `noteRead` and `rested`.
   */
  land(verdict: RestVerdict, carried: Pick<SessionRest, "read" | "readBy"> = { read: false }): void {
    this.current = verdict;
    const here = this.port.here();
    this.readBy = new Set([...here.map((p) => p.id), ...(carried.readBy ?? [])]);
    this.read = (carried.read && !carried.readBy) || (this.port.viewers() > 0 && here.length === 0);
  }

  /** Mark the row read where the verdict landed read, behind its `rest` event. */
  noteRead(): void {
    if (this.read || this.readBy.size > 0) this.port.markRead(this.read, [...this.readBy]);
  }

  /** What the rest arms, once its verdict has landed and been written. */
  async rested(event: Omit<Extract<HoldEvent, { type: "rested" }>, "type" | "facts">, need: FactsNeeded = {}): Promise<void> {
    await this.apply({ type: "rested", ...event, facts: await this.port.facts({ ...need, idles: true }) });
  }

  /** The turn has ended and been handed to its verdict: the ask nudge and the park. `wordless` where it said nothing (AFK-9959). */
  async settled(wordless = false): Promise<void> {
    await this.apply({ type: "settled", wordless, facts: await this.port.facts({ todo: true, parkable: true }) });
  }

  /** The last Do asking let go (AFK-1088). */
  async released(endsOnFinish: () => Promise<boolean>): Promise<void> {
    if (this.armed("finish") || this.current?.state !== "finished") return;
    await this.apply({ type: "released", endsOnFinish: await endsOnFinish(), facts: await this.port.facts({}) });
  }

  /**
   * A viewer opened it (AFK-266): reading is what opening the pane means.
   * By that person alone where it names one (AFK-1132). True where this
   * changed the read, so the caller marks the row.
   */
  viewed(personId: string | null): void {
    if (!this.current || this.read || (personId && this.readBy.has(personId))) return;
    if (personId) this.readBy.add(personId);
    else this.read = true;
    this.noteRead();
  }

  /** The last viewer left: an armed ask nudge counts its cool-down from now (AFK-998). */
  viewerLeft(): void {
    if (this.holds.askNudge !== "armed") return;
    void this.port.facts({}).then((facts) => this.apply({ type: "viewerLeft", facts }));
  }

  /** An idle session adopted with the reading it was at (AFK-752), read flag and all. */
  restore(rest: SessionRest): void {
    const { read, readBy, ...verdict } = rest;
    this.current = verdict;
    this.read = read && !readBy;
    this.readBy = new Set(readBy ?? []);
  }

  /** Adopted: the ask nudge, read back from the log (AFK-862). */
  async adoptedNudge(event: Omit<Extract<HoldEvent, { type: "adoptedNudge" }>, "type" | "facts">): Promise<void> {
    await this.apply({ type: "adoptedNudge", ...event, facts: await this.port.facts({}) });
  }

  /** Adopted idle and running again: the park, finish and ceiling holds from when it came to rest. */
  async adopted(event: Omit<Extract<HoldEvent, { type: "adopted" }>, "type" | "facts">): Promise<void> {
    await this.apply({ type: "adopted", ...event, facts: await this.port.facts({ todo: true, parkable: true, idles: true }) });
  }

  /**
   * Step, then run what it says: the timers at once, in the same tick as the
   * state they belong to, and the acts after, in order.
   */
  private async apply(event: HoldEvent): Promise<void> {
    const { state, effects } = step(this.holds, event, this.port.now());
    this.holds = state;
    for (const effect of effects) {
      if (effect.type === "arm") this.arm(effect.hold, effect.spaced ? this.port.spaced(effect.at) : effect.at);
      else if (effect.type === "cancel") this.clear(effect.hold);
    }
    for (const effect of effects) await this.run(effect);
  }

  private arm(hold: Hold, at: number): void {
    this.clear(hold);
    const slot = { timer: setTimeout(() => void this.fire(hold, slot), Math.max(0, at - this.port.now())) };
    slot.timer.unref?.();
    this.timers.set(hold, slot);
  }

  private async run(effect: HoldEffect): Promise<void> {
    switch (effect.type) {
      case "arm":
      case "cancel":
        return;
      case "send":
        await this.port.send(effect.hold);
        return;
      case "end":
        await this.port.end(effect);
        return;
      case "lift": {
        const was = this.current;
        if (was?.state !== "waiting") return;
        // Past the end the rest named, the line says so (AFK-14267).
        const lead = ceilingLead(effect.until, WAITING_CEILING_LINE);
        const line = was.line ? `${lead}: ${was.line}` : lead;
        this.land({ state: "needs_you", line, said: "waiting" });
        await this.port.lifted(effect.waitedMs);
        this.noteRead();
        return;
      }
    }
  }

  private clear(hold: Hold): void {
    const slot = this.timers.get(hold);
    if (slot) clearTimeout(slot.timer);
    this.timers.delete(hold);
  }

  /**
   * A hold's time came. The facts it checks are read first, and a hold armed
   * again meanwhile — a new rest's — is left to its own timer, so a stale
   * one never acts on the new rest early.
   */
  private async fire(hold: Hold, slot: { timer: ReturnType<typeof setTimeout> }): Promise<void> {
    if (this.timers.get(hold) !== slot) return;
    this.timers.delete(hold);
    const need: FactsNeeded =
      hold === "park" || hold === "ceiling"
        ? { todo: true, parkable: true }
        : hold === "close_nudge"
          ? { todo: true }
          : hold === "idle"
            ? { idles: true, idleHeld: true }
            : {};
    const facts = await this.port.facts(need);
    if (this.timers.has(hold) || this.holds.due[hold] === undefined) return;
    await this.apply({ type: "fired", hold, facts });
  }

  /** Cancel every timer: a server that lost the session (a test stands a restart in this way). */
  dispose(): void {
    for (const hold of HOLDS) this.clear(hold);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }
}

/** What a `waiting` line says once the ceiling has turned it (AFK-569). */
export const WAITING_CEILING_LINE = "Still waiting after an hour";
