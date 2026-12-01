/**
 * A live session's card slot (AFK-1109): the one tool call frozen on a
 * human, and the only writer of `permission_resolved`.
 *
 * A card is opened by `open` and ended exactly once, by one of three moves:
 * `end` (answered, declined, dropped), `storeAway` (the user stepped away
 * from it, AFK-893) or `retire` (its process is gone, or replaced by an
 * adoption, AFK-817, AFK-703). Every one of them goes through `finish`, which
 * holds the order AFK-817 settled: an answer, or a store, is written before
 * the call lets go, so a write that fails leaves the card on the slot for
 * the next press; a decline or a drop lets go whatever the store says, its
 * write asked first so it keeps its place among the session's events.
 *
 * What differs between card kinds is a row (`CardRow`), never a branch on a
 * tool name here: whether the call is parked in this process (so an
 * interrupt turns it down), whether it runs on the card clock, and its
 * stored form.
 *
 * One per `LiveSession` instance, never at module level: instrumentation and
 * the routes load separate copies of the module. In memory by design
 * (AFK-817): a card never outlives the process that asked it.
 */
import { randomUUID } from "node:crypto";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { Actor } from "./domain/jobs";

/* Deny strings mirror the VSCode extension verbatim — read out of its webview
   bundle and recorded in the *VSCode chat parity* document in afk's own doc
   store. A bare deny stops the turn; a deny with a reason lets Claude
   continue. */
export const DENY_DEFAULT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
export const DENY_REASON_PREFIX =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user provided the following reason for the rejection: ";

/** What becomes of a card of one tool. */
export interface CardRow {
  /**
   * The call is parked in this process (`ask_questions`, `request_command`,
   * an approval card): an interrupt or an End declines it, since nothing
   * else would let its handler return. Claude Code's own permission prompt
   * dies with the aborted turn inside the CLI, and is not.
   */
  inProcess: boolean;
  /** It has a stored form, so it is stored once it sits `parkMs` with nobody watching (AFK-893). */
  clock: boolean;
  /**
   * Store it for a user who stepped away: the call's result, or null where
   * nothing was stored and the card stays on the slot as it was.
   */
  store?: (input: Record<string, unknown>, requestId: string) => Promise<PermissionResult | null>;
}

/** A card with no row: Claude Code's own permission prompt. */
export const PLAIN_CARD: CardRow = { inProcess: false, clock: false };

/** How a card on the slot ends, from outside it. */
export type CardEnd =
  | {
      kind: "answered";
      allow: boolean;
      message?: string;
      /** Answer vehicle: AskUserQuestion approvals carry {questions, answers}. */
      updatedInput?: Record<string, unknown>;
      /** Who decided, as the sign-in gate saw them (AFK-651), and as an act records them. */
      person?: string;
      byPerson?: Actor | null;
    }
  /** Turned down by an interrupt or an End: only a card parked in this process. */
  | { kind: "declined" }
  /** The CLI stopped waiting on it (AFK-817): neither a yes nor a no. */
  | { kind: "dropped" };

export interface PendingCard {
  readonly requestId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

interface Slot extends PendingCard {
  resolve: (r: PermissionResult, by?: Actor | null) => void;
  /** An answer is being written: a second press, or an interrupt, leaves it be (AFK-817). */
  answering: boolean;
}

/** What the slot needs of its session. Every member is a port a test can fake. */
export interface CardSlotHost {
  emit(type: "permission_request" | "permission_resolved", payload: Record<string, unknown>): Promise<unknown>;
  /** A card went up: the session is waiting on a human. */
  awaiting(): Promise<void>;
  /** The card came down: the turn goes on, where it was waiting on it. */
  released(): Promise<void>;
  /** Told once the card is up, for the bell and the phone push. */
  opened(card: PendingCard): void;
  rowOf(toolName: string): CardRow;
  /** Somebody has this session on screen: a watched card is never stored. */
  watched(): boolean;
  /**
   * The user stepped away (AFK-893): presence is rolled back for the store,
   * and the function returned puts it back where nothing was stored.
   */
  stepAway(): () => void;
  /** And it was stored: presence is saved as it now stands. */
  steppedAway(): void;
  /** The request the log still holds open, if any. */
  openInLog(): Promise<string | null>;
  parkMs(): number;
  now(): number;
  setTimer(fn: () => void, ms: number): void;
  error(what: string, e: unknown): void;
}

/** How a card is opened. */
export interface CardOpenOpts {
  /** `ask_questions` mints its own: the grill has to name the call it parks. */
  requestId?: string;
  reason?: string;
  /**
   * The CLI stopped waiting (AFK-817): its turn was interrupted, or the
   * runner holding the call went away. The card goes with it rather than
   * staying drawn for a call nobody holds.
   */
  signal?: AbortSignal;
}

export class CardSlot {
  private slot: Slot | null = null;
  /** The card clock (AFK-893): the card on it, and since when. Only a row with `clock` runs it. */
  private clock: { requestId: string; since: number } | null = null;

  constructor(private readonly host: CardSlotHost) {}

  /** The card on the slot, or null. */
  get pending(): PendingCard | null {
    return this.slot;
  }

  /** Whether `requestId` is the card on the slot, with no answer being written: what a press may reach. */
  answerable(requestId: string): boolean {
    return this.slot?.requestId === requestId && !this.slot.answering;
  }

  /**
   * Put a card up and wait for how it ends. The slot is taken synchronously,
   * before the first await, so a caller can announce what it parked right
   * after calling this.
   */
  async open(toolName: string, input: Record<string, unknown>, opts: CardOpenOpts = {}): Promise<PermissionResult> {
    return (await this.decide(toolName, input, opts)).result;
  }

  /**
   * `open`, saying too who answered it (AFK-2050): the person whose press
   * ended the card, as `permission_resolved` records them, and null where
   * nobody did — a decline, a drop, a store, a retirement.
   */
  async decide(
    toolName: string,
    input: Record<string, unknown>,
    opts: CardOpenOpts = {},
  ): Promise<{ result: PermissionResult; by: Actor | null }> {
    const requestId = opts.requestId ?? randomUUID();
    const decided = new Promise<{ result: PermissionResult; by: Actor | null }>((resolve) => {
      this.slot = { requestId, toolName, input, resolve: (result, by) => resolve({ result, by: by ?? null }), answering: false };
    });
    if (this.host.rowOf(toolName).clock) {
      this.clock = { requestId, since: this.host.now() };
      this.storeWhenDue();
    }
    opts.signal?.addEventListener(
      "abort",
      () => void this.end(requestId, { kind: "dropped" }).catch((e) => this.host.error(`close card ${requestId}`, e)),
      { once: true },
    );
    await this.host.awaiting();
    const card = this.slot;
    if (card?.requestId === requestId) this.host.opened(card);
    await this.host.emit("permission_request", { requestId, toolName, input, reason: opts.reason });
    return await decided;
  }

  /**
   * End the card on the slot, if it is `requestId` and no answer is being
   * written. False where nothing was ended: another card, none, one already
   * being answered, or a decline of a card not parked in this process.
   */
  async end(requestId: string, how: CardEnd): Promise<boolean> {
    const card = this.slot;
    if (!card || card.requestId !== requestId || card.answering) return false;
    switch (how.kind) {
      case "answered": {
        const { allow, message, updatedInput, person, byPerson } = how;
        await this.finish(
          card,
          { requestId, allow, message, ...(person ? { person } : {}), ...(byPerson ? { byPerson } : {}) },
          allow
            ? { behavior: "allow", updatedInput: updatedInput ?? card.input }
            : {
                behavior: "deny",
                message: message ? DENY_REASON_PREFIX + message : DENY_DEFAULT,
                // Extension semantics: no reason = stop the turn; with a reason,
                // Claude keeps going and works the feedback in.
                interrupt: !message,
              },
          true,
          byPerson ?? null,
        );
        return true;
      }
      case "declined":
        if (!this.host.rowOf(card.toolName).inProcess) return false;
        await this.finish(card, { requestId, allow: false }, letGo(), false);
        return true;
      case "dropped":
        await this.finish(card, { requestId, gone: true }, letGo(), false);
        return true;
    }
  }

  /**
   * A card never outlives the process that asked it (AFK-817). At a
   * session's end, and as a new process comes up, a card the log still holds
   * open is closed as `gone`: nothing will answer it, and a press on it would
   * reach a slot nobody holds. An adoption closes it as `replaced` instead,
   * since the runner asks the same call again (AFK-703). A card being
   * answered keeps its call, and the answer resolves it.
   */
  async retire(how: "gone" | "replaced"): Promise<void> {
    const card = this.slot;
    if (card && !card.answering) {
      this.drop(card);
      card.resolve(letGo());
    }
    const open = await this.host.openInLog();
    if (open) await this.host.emit("permission_resolved", { requestId: open, [how]: true });
  }

  /** The last viewer left: a card already past its bound is stored now (AFK-893). */
  viewerLeft(): void {
    this.storeWhenDue();
  }

  /**
   * A live card the user walked away from, stored (AFK-893): one whose row
   * has a stored form, that has sat on the slot past `parkMs` while nobody
   * has this session on screen. The user is no longer in this turn, so it
   * goes exactly as a card raised off-turn does (AFK-588, AFK-890): its
   * stored rows are written, the call resolves stored, and the turn ends on
   * a stored card. False where nothing was stored — not due, watched,
   * answered meanwhile, or no stored form here — and the card stays on the
   * slot as it was.
   */
  async storeAway(now = this.host.now()): Promise<boolean> {
    const card = this.slot;
    const open = this.clock;
    if (!card || card.answering || !open || open.requestId !== card.requestId) return false;
    const row = this.host.rowOf(card.toolName);
    if (!row.clock || this.host.watched()) return false;
    if (now - open.since < this.host.parkMs()) return false;
    // Held against a press meanwhile; let go below if nothing was stored.
    card.answering = true;
    const restore = this.host.stepAway();
    let result: PermissionResult | null = null;
    try {
      result = (await row.store?.(card.input, card.requestId)) ?? null;
    } finally {
      if (!result) {
        restore();
        card.answering = false;
      }
    }
    if (!result) return false;
    this.host.steppedAway();
    await this.finish(card, { requestId: card.requestId, gone: true, steppedAway: true }, result, true);
    return true;
  }

  /**
   * `storeAway` once the card on the clock has sat `parkMs`. A timer can
   * fire a millisecond early, so whatever is left is waited out afresh, for
   * as long as the same card is open; a viewer on it when it is due leaves
   * it, and the last one leaving asks again.
   */
  private storeWhenDue(): void {
    const open = this.clock;
    if (!open || this.slot?.requestId !== open.requestId) return;
    const left = open.since + this.host.parkMs() - this.host.now();
    if (left > 0) {
      this.host.setTimer(() => {
        if (this.clock === open) this.storeWhenDue();
      }, left + 1);
      return;
    }
    void this.storeAway().catch((e) => this.host.error("store its card", e));
  }

  /**
   * The one close path. `writeFirst` (an answer, a store) writes before the
   * call lets go, and a write that fails leaves the card on the slot for the
   * next press (AFK-637's `colima stop` card, AFK-817). Otherwise (a decline,
   * a drop) the call is let go whatever the store says, so a Stop or an End
   * pressed while the store is down still frees the CLI; its write is asked
   * first, so it keeps its place among the session's events.
   */
  private async finish(
    card: Slot,
    payload: Record<string, unknown>,
    result: PermissionResult,
    writeFirst: boolean,
    by: Actor | null = null,
  ) {
    if (writeFirst) {
      card.answering = true;
      try {
        await this.host.emit("permission_resolved", payload);
      } catch (e) {
        card.answering = false;
        throw e;
      }
      this.drop(card);
      card.resolve(result, by);
    } else {
      this.drop(card);
      const written = this.host.emit("permission_resolved", payload);
      card.resolve(result);
      await written;
    }
    await this.host.released();
  }

  private drop(card: Slot) {
    if (this.slot === card) this.slot = null;
    if (this.clock?.requestId === card.requestId) this.clock = null;
  }
}

/** A card closed without an answer lets its call go as a plain deny, the turn going on. */
function letGo(): PermissionResult {
  return { behavior: "deny", message: DENY_DEFAULT, interrupt: false };
}
