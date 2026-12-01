import { designPinLink, type StoredCard, type StoredCommand, type StoredProposal } from "@/lib/domain/cards";
import type { GrillView } from "./grill";
import { COMMAND_TOOL, QUESTIONS_TOOL, type Item } from "./transcript";
import type { AskQuestionSpec } from "./question-types";

/**
 * Which card owns the bottom of a session's panel (AFK-1108): the browser's
 * half of the card slot, whose server half is `card-slot.ts` (AFK-1109). One card at a
 * time, decided here and nowhere else: the panel draws `slot.kind`, keys its
 * fold by `slot.id`, and reads Escape and the working row off the flags,
 * where each used to name its own subset of the kinds and they drifted
 * (AFK-875 fixed one such drift in the composer).
 *
 * Ranked by what the session is parked on (AFK-1083's answer, 20 Oct 2026):
 *
 * 1. The live card on the permission slot — the grill when `ask_questions` is
 *    the pending call, otherwise the permission card or the command card.
 * 2. A held grill tail: a grill with no pending call while the session
 *    re-plans. A live card outranks it, because the CLI waits on that card
 *    and a tail's answers reach the session only at its next ask, which it
 *    cannot make while blocked.
 * 3. The stored question, then the stored command, then the stored proposal
 *    (AFK-588, AFK-890, AFK-891), only where no live card is up.
 * 4. The line saying an answer is queued for a slot (AFK-626).
 *
 * The aside (AFK-1283) is the one card drawn beside the slot: a live question
 * out with an origin or a role steps aside for the stored card, folded to its
 * one line under it, wherever the panel is opened (AFK-1564) — the stored card
 * is what put the session in Needs you. A live question that is the user's own
 * still holds the slot.
 */

type Permission = Extract<Item, { kind: "permission" }>;

export type Slot =
  | { kind: "none" }
  | { kind: "grill"; grill: GrillView }
  | { kind: "permission"; card: Permission }
  | { kind: "command"; card: Permission }
  | { kind: "stored-question"; head: StoredCard; grill: GrillView }
  | { kind: "stored-command"; head: StoredCard; command: StoredCommand }
  | { kind: "stored-proposal"; head: StoredCard; proposal: StoredProposal }
  | { kind: "queued"; line: string };

export type CardSlot = Slot & {
  /** What the fold is keyed by: one per card, one for a whole grill, null with no card. */
  id: string | null;
  /** A card is up: an open one takes the bottom from the composer (folded, the composer comes back). */
  ownsBottom: boolean;
  /**
   * Plain Escape outside a card must not interrupt the session: a live card
   * is up, which an interrupt would turn down. A stored card does not hold it
   * (AFK-1083's answer): the session is not parked on it, and Escape is the
   * only key that stops the work it may be busy with meanwhile.
   */
  holdsEscape: boolean;
  /** The session is parked on a live card, so it is not working: no working row. */
  parked: boolean;
  /** The routed live question stepped aside for a stored card (AFK-1283, AFK-1564), drawn after the slot. */
  aside: GrillView | null;
};

export interface CardSlotInput {
  /** The session's pending permission, whatever tool it is for. */
  pending: Permission | null;
  /** The live question queue, held or on the slot. */
  grill: GrillView | null;
  /** The session's stored cards, head first. */
  stored: StoredCard[];
  /** Why an answered Do has not resumed yet, where it is queued for a slot. */
  queued: string | null;
}

/** A stored card's question in the shape today's card draws (AFK-588). */
export function storedAsk(q: StoredCard): AskQuestionSpec {
  return {
    question: q.question,
    ...(q.header ? { header: q.header } : {}),
    options: q.options,
    ...(q.multiSelect ? { multiSelect: true } : {}),
    ...(q.canvasUrl ? { canvas_url: q.canvasUrl } : {}),
    ...(q.design ? { design: designPinLink(q.design) } : {}),
    // Served by id, so the path is only a flag that there is one.
    ...(q.hasImage ? { image: q.id } : {}),
    ...(q.hand ? { hand: q.hand } : {}),
    ...(q.opsOff ? { opsOff: true } : {}),
  };
}

/** The stored head as a grill: the head's batch is a chain (AFK-761), so what follows it there is what the card counts. */
function storedGrill(stored: StoredCard[]): GrillView {
  const head = stored[0];
  const next = (head.batch ? stored.slice(1).filter((q) => q.batch?.id === head.batch?.id) : stored.slice(1)).filter(
    (q) => !q.command && !q.card,
  );
  const grill: GrillView = { current: storedAsk(head), upcoming: next.map(storedAsk), settled: [], estimate: 0 };
  if (head.forwardedBy) grill.forwarded = { by: head.forwardedBy, ...(head.why ? { why: head.why } : {}) };
  return grill;
}

function decide(input: CardSlotInput, grill: GrillView | null): Slot {
  const { pending, stored, queued } = input;
  const live = pending?.toolName === QUESTIONS_TOOL;
  if (grill && live) return { kind: "grill", grill };
  if (pending && pending.toolName === COMMAND_TOOL) return { kind: "command", card: pending };
  if (pending && !live) return { kind: "permission", card: pending };
  if (grill) return { kind: "grill", grill };
  // Past here the only pending call is an ask_questions with nothing of its
  // own to draw: between a resolve and its refill, or stepped aside.
  const head = stored[0];
  if (head?.command) return { kind: "stored-command", head, command: head.command };
  if (head?.card) return { kind: "stored-proposal", head, proposal: head.card };
  if (head) return { kind: "stored-question", head, grill: storedGrill(stored) };
  if (queued) return { kind: "queued", line: queued };
  return { kind: "none" };
}

function idOf(slot: Slot): string | null {
  switch (slot.kind) {
    case "grill":
      // One id for the whole grill, not one per question (a fold you chose
      // sticks across the queue); routed out to an origin it is its own card
      // (AFK-178), arriving folded and opening afresh when it comes back.
      return slot.grill.routedTo ? "grill-routed" : "grill";
    case "permission":
    case "command":
      return slot.card.requestId;
    case "stored-question":
    case "stored-command":
    case "stored-proposal":
      return `stored:${slot.head.id}`;
    case "queued":
    case "none":
      return null;
  }
}

export function cardSlot(input: CardSlotInput): CardSlot {
  const { pending, grill, stored } = input;
  const aside = grill?.routedTo && stored.length > 0 ? grill : null;
  const slot = decide(input, aside ? null : grill);
  const parked = pending !== null || grill !== null;
  return {
    ...slot,
    id: idOf(slot),
    ownsBottom: (slot.kind !== "none" && slot.kind !== "queued") || aside !== null,
    holdsEscape: parked,
    parked,
    aside,
  };
}
