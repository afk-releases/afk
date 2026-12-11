import { actorOf } from "./actor";
import { calledByCommand, noteStored } from "./call-via";
import { cardVote, groupOfCard, heldBack } from "./approvals";
import { scopeOfSession } from "./scope-of";
import { askeeOf } from "./owners";
import type { AskQuestionSpec } from "./question-types";
import { CardSlot, DENY_REASON_PREFIX, PLAIN_CARD, type CardRow, type PendingCard } from "./card-slot";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { log } from "./log";
import { getTodo } from "./store/bound/products";
import { getSession, openPermissionRequest } from "./store/bound/sessions";
import { notifySessionBlocked, sessionWarrant } from "./push";
import type { SessionEvent } from "./domain/chrome-status";
import type { SessionStatus } from "./domain/sessions";
import type { DeliveryCard, PolicyProposal, RequestCommandCall, ToolCard } from "./session-channels";
import type { UpstreamCard } from "./upstream/card";
import { formatCardStored, proposalLine, withAfkCall, type CardVerdict, type CardWait } from "./stored-card";
import { formatCommandOutcome, type CommandOutcome } from "./command-outcome";
import { commandFieldsRefusal, formatCommandStored } from "./command-card";
import type { TurnPresence } from "./turn-presence";
import type { LiveSessionFace, LiveSessionInternals } from "./live-session-face";
import {
  COMMAND_TOOL,
  OPS_POLICY_TOOL,
  DECLARED_TOOL_CARD,
  UPSTREAM_ISSUE_CARD,
  DELIVERY_TOOL,
  REPO_GUARDS_CARD,
  QUESTIONS_TOOL,
} from "./transcript";
import type { SessionSpec, StoredCardId } from "./session-spec";

/**
 * A live session's card slot, and the cards it opens for a person:
 * permissions, `request_command`, and the proposals an Ops policy write, a
 * delivery and a declared tool put on it (AFK-5221, SM4 of AFK-5132's plan). Each `LiveSession` holds one, as `cards`, handed the
 * session through the face below the manager and the internals it keeps.
 */

/** The cards stored rather than parked off-turn (AFK-891). An Ops policy write keeps its refusal, and is not one. */
export const STORABLE_CARDS: ReadonlySet<string> = new Set([
  DELIVERY_TOOL,
  REPO_GUARDS_CARD,
  DECLARED_TOOL_CARD,
  UPSTREAM_ISSUE_CARD,
]);

/** A stored card's words as the call's result, for a card the user stepped away from (AFK-893); null where nothing was stored. */
function storedAway(words: string | null): PermissionResult | null {
  return words ? { behavior: "allow", updatedInput: { storedAway: words } } : null;
}

/**
 * How long a Do's routed questions may sit unanswered with its origin, or
 * a role, before they are held for it and the Do parks, giving its slot
 * back (AFK-589). Of 721 batches routed to origins from 20 Sep to 8 Oct
 * 2026, 702 were answered inside it; the longest were two Dos held all
 * night behind an origin's own card to a sleeping user.
 */
export const ROUTE_PARK_MS = 15 * 60_000;

/**
 * The bound in force: `AFK_ROUTE_PARK_MS` on a scratch server, so a live
 * check need not wait
 * fifteen minutes. Unset, or not a positive whole number, reads the bound.
 */
export function routeParkMs(): number {
  const n = Number.parseInt(process.env.AFK_ROUTE_PARK_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : ROUTE_PARK_MS;
}

/** The session's questions, whose card is stored as they are (`session-asking.ts`'s `storeAway`), and which carry a routed command (AFK-7220). */
export interface QuestionsStore {
  storeAway(requestId: string): Promise<PermissionResult | null>;
  askCommand(call: RequestCommandCall): Promise<string>;
}

export class SessionCards {
  constructor(
    private readonly session: LiveSessionFace,
    private readonly inside: LiveSessionInternals<SessionSpec>,
    private readonly questions: () => QuestionsStore,
  ) {}

  private get id(): string {
    return this.session.id;
  }
  private get status(): SessionStatus {
    return this.session.status;
  }
  private get userTurn(): boolean {
    return this.session.userTurn;
  }
  /**
   * Whether someone the card on screen waits on has the session open: for
   * a question, its owner, the person it names or anyone in the turn
   * (AFK-13842); for any other card, its owner (AFK-1040).
   */
  private get addresseeWatching(): boolean {
    const pending = this.card.pending;
    if (pending?.toolName !== QUESTIONS_TOOL) return this.session.addresseeWatching;
    const questions = (pending.input as { questions?: AskQuestionSpec[] }).questions ?? [];
    return this.session.askeeWatching(askeeOf(questions)?.id ?? null);
  }
  private get spec(): SessionSpec | null {
    return this.inside.spec();
  }
  private get presence(): Pick<TurnPresence, "stepAway" | "save"> {
    return this.inside.presence();
  }
  private get turn(): { storedCard: boolean } {
    return this.inside.turn();
  }
  private emit(type: string, payload: unknown): Promise<SessionEvent> {
    return this.inside.emit(type, payload);
  }
  private setStatus(status: SessionStatus): Promise<void> {
    return this.inside.setStatus(status);
  }

  /**
   * The card slot (AFK-1109): the one tool call frozen on a human, and the
   * only writer of `permission_resolved`. What differs between card kinds is
   * a row (`cardRowOf`).
   */
  readonly card: CardSlot = new CardSlot({
    emit: (type, payload) => this.emit(type, payload),
    awaiting: () => this.setStatus("awaiting_permission"),
    released: async () => {
      if (this.status === "awaiting_permission") await this.setStatus("running");
    },
    // Every altitude, not just the ones with a spec hook: being blocked on a
    // human is the one moment where being away from the machine costs you.
    // The predicate is re-asked after the grace period, so a prompt you
    // answer at your desk never reaches your phone at all.
    opened: ({ requestId, toolName }) =>
      notifySessionBlocked(this.id, toolName, () =>
        sessionWarrant({
          movedOn: this.card.pending?.requestId !== requestId,
          viewer: this.addresseeWatching,
          // A card in a turn the user did not start is an Inbox item (AFK-686).
          notYourTurn: !this.userTurn,
        }),
      ),
    rowOf: (toolName) => this.cardRowOf(toolName),
    watched: () => this.addresseeWatching,
    // The user is no longer in this turn (AFK-893): the store reads it so.
    stepAway: () => this.presence.stepAway(),
    steppedAway: () => this.presence.save(),
    openInLog: () => openPermissionRequest(this.id),
    parkMs: () => routeParkMs(),
    now: () => Date.now(),
    setTimer: (fn, ms) => void setTimeout(fn, ms).unref?.(),
    error: (what, e) => log.error("session-manager", `session ${this.id} could not ${what}`, e),
  });

  /** The card on the slot, if any: what the gates and the answer route read. */
  get pendingPermission(): PendingCard | null {
    return this.card.pending;
  }

  /**
   * What becomes of a card of this tool (AFK-1109): a new card kind is a row
   * here. The stored forms are this session's spec hooks, so a session with
   * none keeps its card on the slot, as one whose store fails does.
   */
  private cardRowOf(toolName: string): CardRow {
    if (toolName === QUESTIONS_TOOL) {
      return {
        inProcess: true,
        clock: true,
        store: async (_input, requestId) => await this.questions().storeAway(requestId),
      };
    }
    if (toolName === COMMAND_TOOL) {
      return {
        inProcess: true,
        clock: true,
        store: async (input) => storedAway(await this.deferCommand(input as unknown as RequestCommandCall, true)),
      };
    }
    // An Ops policy write keeps its refusal, and has no stored form (AFK-891).
    if (toolName === OPS_POLICY_TOOL) return { inProcess: true, clock: false };
    if (STORABLE_CARDS.has(toolName)) {
      return {
        inProcess: true,
        clock: true,
        store: async (input) => storedAway(await this.deferCard(toolName, input, true)),
      };
    }
    return PLAIN_CARD;
  }

  async resolvePermission(
    requestId: string,
    allow: boolean,
    message?: string,
    /** Answer vehicle: AskUserQuestion approvals carry {questions, answers}. */
    updatedInput?: Record<string, unknown>,
    /** Who decided, as the sign-in gate saw them (AFK-651). */
    person?: string,
    /** Where Proof session pressed (AFK-11839): the ref of the session whose steps did, as the proxy handed it on. */
    pressedBy?: string,
  ) {
    const pending = this.card.pending;
    if (!pending || !this.card.answerable(requestId)) return false;
    // An approval card is its approver group's alone, and an allow goes
    // ahead once enough different people in it have given one (AFK-1041,
    // ADR 0079). `GateHeld` says which, for the route to answer.
    if (groupOfCard(pending.toolName, pending.input)) {
      const scope = await scopeOfSession(this.id);
      const row = await getSession(this.id);
      const todo = row?.altitude === "todo" ? await getTodo(row.attachId) : null;
      heldBack(
        await cardVote({
          key: `live:${this.id}:${requestId}`,
          tool: pending.toolName,
          proposal: pending.input,
          productId: scope?.kind === "product" ? scope.id : null,
          on: todo?.ref ?? row?.ref ?? null,
          person: await actorOf(person),
          approve: allow,
          note: message ?? null,
          pressedBy: pressedBy ?? null,
        }),
      );
      if (this.card.pending !== pending || !this.card.answerable(requestId)) return false;
    }
    const byPerson = await actorOf(person);
    return await this.card.end(requestId, { kind: "answered", allow, message, updatedInput, person, byPerson });
  }

  /**
   * `request_command`, from the tool handler's side (AFK-276): park the call
   * on the pending-permission slot under the tool's own name, and turn what
   * the card sends back into the sentence the agent reads.
   *
   * The slot rather than a channel of its own for the reason `askQuestions`
   * gives above — a card is a tool call frozen on a human, and every surface
   * that answers "is something waiting on you?" already reads this slot, so
   * the waiting badge, the bell and the phone push arrive with no code here.
   * There is no queue behind this one and no speculation, so it is the whole
   * of the parking: one call, one card, one answer.
   *
   * **`ran` is only ever true because the card said so.** A resolution with
   * no `updatedInput` falls back to the call's own input, which carries no
   * `ran` at all — so an allow from anywhere that is not the card reads as
   * not run, and a deny does too, carrying its reason as the human's words.
   * Every way of getting this wrong lands on "it did not run", which is the
   * half the session can recover from.
   */
  async requestCommand(input: RequestCommandCall): Promise<string> {
    // In a turn the user did not start, every session but the ops manager
    // says why the act is the user's and what it tried (AFK-7220), and the
    // command goes to the ops manager first where it takes questions, by the
    // hand question's route.
    if (this.commandOffTurn()) {
      const asker = this.spec?.route?.asker;
      if (asker !== "ops_manager") {
        const refusal = commandFieldsRefusal(input);
        if (refusal) throw new Error(refusal);
        if (this.spec?.route?.rolesOn.includes("ops_manager")) return await this.questions().askCommand(input);
      }
    }
    // Otherwise it is stored rather than parked (AFK-890), as a question is
    // (AFK-588).
    const stored = await this.deferCommand(input);
    if (stored) return stored;
    const result = await this.card.open(COMMAND_TOOL, input as unknown as Record<string, unknown>);
    if (result.behavior === "deny") {
      const reason = result.message.startsWith(DENY_REASON_PREFIX)
        ? result.message.slice(DENY_REASON_PREFIX.length)
        : "";
      return formatCommandOutcome({ ran: false, ...(reason ? { note: reason } : {}) });
    }
    // Stored once the user stepped away from it (AFK-893).
    const away = (result.updatedInput as { storedAway?: unknown } | undefined)?.storedAway;
    if (typeof away === "string") return away;
    const u = (result.updatedInput ?? {}) as Partial<CommandOutcome>;
    const note = typeof u.note === "string" && u.note.trim() ? u.note.trim() : undefined;
    return formatCommandOutcome({ ran: u.ran === true, ...(note ? { note } : {}) });
  }

  /**
   * Whether a command would be stored rather than carded (AFK-890): the
   * session can store one, and the person its cards go to is not in this
   * turn, or the call came through `afk-tool` (AFK-7504). Read as
   * `deferCommand`'s hook reads it.
   */
  private commandOffTurn(): boolean {
    return !!this.spec?.deferCommand && (calledByCommand() || !this.session.addresseePresent);
  }

  /**
   * Store a command the user is not in this turn to see (AFK-890), and say
   * so as the call's result: `deferAsk`'s move for `request_command`. The
   * turn is marked as having stored a card, so its end is carried as
   * waiting and a Do's floor parks it. Null where nothing was stored — the
   * user is in this turn, or the write failed — and the card parks on the
   * slot as it always has.
   */
  private async deferCommand(input: RequestCommandCall, away = false): Promise<string | null> {
    const hook = this.spec?.deferCommand;
    if (!hook) return null;
    let id: string | null;
    try {
      id = await hook(input);
    } catch (e) {
      // A command that cannot be stored is a card the user answers.
      log.error("session-manager", `could not store ${this.id}'s command`, e);
      id = null;
    }
    if (!id) return null;
    this.turn.storedCard = true;
    noteStored();
    await this.emit("command_deferred", { id, title: input.title, card: true, ...(away ? { steppedAway: true } : {}) });
    return formatCommandStored(id, !!this.spec?.parkOnSitting, away, calledByCommand());
  }

  /**
   * A live card the user walked away from, stored (AFK-893): the slot's
   * `storeAway`, which its clock calls once the card has sat `ROUTE_PARK_MS`
   * with nobody watching. The turn then ends on a stored card, which parks a
   * Do.
   */
  async storeCardAway(now = Date.now()): Promise<boolean> {
    return await this.card.storeAway(now);
  }

  /**
   * Store a card the user is not in this turn to see (AFK-891), and say so as
   * the call's result: `deferCommand`'s move for a delivery, a delivery
   * target or a production action. Null where nothing
   * was stored, and the card parks on the slot as it always has.
   */
  private async deferCard(tool: string, proposal: Record<string, unknown>, away = false): Promise<string | null> {
    const hook = this.spec?.deferCard;
    if (!hook) return null;
    let stored: StoredCardId | null;
    try {
      stored = await hook(tool, proposal);
    } catch (e) {
      // A card that cannot be stored is a card the user answers.
      log.error("session-manager", `could not store ${this.id}'s card`, e);
      stored = null;
    }
    if (!stored) return null;
    const { id, nobody } = stored;
    this.turn.storedCard = true;
    noteStored();
    const line = proposalLine(tool, proposal);
    await this.emit("card_deferred", { id, toolName: tool, title: line, ...(away ? { steppedAway: true } : {}) });
    const note = formatCardStored(id, line, !!this.spec?.parkOnSitting, away, nobody, calledByCommand());
    return stored.afkCalls ? withAfkCall(note) : note;
  }

  /**
   * A card's write — the Ops policy (AFK-437), a delivery, a tool — from the
   * tool handler's side: the proposal parks on the permission slot under the
   * name the card draws it by — same card, same bell, same push — and the
   * verdict comes back here rather than to the SDK, which has already let
   * the call through to its handler. A reason typed beside No travels back,
   * so the session can act on it.
   */
  async approveProposal(
    toolName: string,
    proposal: PolicyProposal | ToolCard | DeliveryCard | UpstreamCard,
    wait: CardWait = {},
  ): Promise<CardVerdict> {
    // A card the user is not in this turn to see is stored rather than parked
    // (AFK-891), and its answer is spent by the identical call that follows.
    // An Ops policy write is not among them: it keeps its refusal.
    if (STORABLE_CARDS.has(toolName)) {
      const p = proposal as unknown as Record<string, unknown>;
      const taken = await this.spec?.takeCard?.(toolName, p);
      if (taken) return taken;
      const stored = await this.deferCard(toolName, p);
      if (stored) return { approved: false, stored };
    }
    // Taken synchronously by `decide`, so the card is on the slot as `parked` is told (AFK-7403).
    const decided = this.card.decide(toolName, proposal as unknown as Record<string, unknown>, wait.signal ? { signal: wait.signal } : {});
    wait.parked?.();
    const { result, by } = await decided;
    // Stored once the user stepped away from it (AFK-893): nothing was written.
    const away = result.behavior === "allow" ? (result.updatedInput as { storedAway?: unknown } | undefined)?.storedAway : undefined;
    if (typeof away === "string") return { approved: false, stored: away };
    if (result.behavior === "allow") {
      return by ? { approved: true, by } : { approved: true };
    }
    const reason = result.message.startsWith(DENY_REASON_PREFIX)
      ? result.message.slice(DENY_REASON_PREFIX.length)
      : "";
    return reason ? { approved: false, reason } : { approved: false };
  }
}
