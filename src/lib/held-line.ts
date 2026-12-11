import { classifyAttachment } from "./attachments";
import type { AttachmentRef } from "./domain/session-events";

/**
 * A person's message held for the turn's end (AFK-13833), as the transcript
 * draws it beneath their bubble and as the agent reads it once it goes:
 * Claude Code builds a message queued mid-turn from its text and image blocks
 * alone, so one carrying any other file waits for the turn to end. The words
 * are the UX manager's call (AFK-13827), written rather than drawn. Isomorphic:
 * the fold names the state, the panel draws the line.
 */

/** Where a held message stands, as its events say. */
export type HeldState =
  | { state: "waiting" }
  | { state: "sent"; how: HeldHow }
  | { state: "carried" }
  | { state: "refused"; reason: string };

/** What sent it: a turn's end, or the start of a process (a revive, or the start a second message was typed into). */
export type HeldHow = "turn" | "start";

/** The `user_input` payload's mark on a held message. */
export const HELD_MARK = "held";

/** Its event once it goes in, naming the `user_input` events it carried. */
export const HELD_SENT_EVENT = "held_sent";

/** Its event where its session's process ended first, and afk revives it for the message. */
export const HELD_CARRIED_EVENT = "held_carried";

/** Its event where it can never go. */
export const HELD_REFUSED_EVENT = "held_refused";

/** The refusals, in afk's words. */
export const HELD_REFUSALS = {
  closed: "its todo is closed, so the session takes no more messages",
  noConversation: "the session has no conversation to resume",
} as const;

/** The files a held message waits on: every one that isn't an image block, which goes mid-turn as it is. */
export function heldFileNames(attachments: readonly Pick<AttachmentRef, "name" | "mediaType">[]): string[] {
  return attachments.filter((a) => classifyAttachment(a.mediaType, a.name) !== "image").map((a) => a.name);
}

/** "a.pdf", "a.pdf and b.txt", "a.pdf, b.txt and c.md". */
export function namesSaid(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "the file";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** A `user_input`'s held mark as its transcript row carries it: its event, the files it waits to send, and that it waits. Nothing where it is unmarked. */
export function heldRow(seq: number, payload: Record<string, unknown>): { held?: { seq: number; names: string[]; state: HeldState } } {
  if (payload[HELD_MARK] !== true) return {};
  const attachments = Array.isArray(payload.attachments) ? (payload.attachments as AttachmentRef[]) : [];
  return { held: { seq, names: heldFileNames(attachments), state: { state: "waiting" } } };
}

/** Where a held message stands once one of its events says so. */
export function heldStateOf(type: string, payload: Record<string, unknown>): HeldState {
  if (type === HELD_SENT_EVENT) return { state: "sent", how: payload.how === "start" ? "start" : "turn" };
  if (type === HELD_CARRIED_EVENT) return { state: "carried" };
  return { state: "refused", reason: String(payload.reason ?? "") };
}

/** The line beneath the person's bubble. */
export function heldLine(held: HeldState, names: readonly string[]): string {
  const files = namesSaid(names);
  switch (held.state) {
    case "waiting":
      return `Waiting for the agent's turn to end to send ${files}.`;
    case "sent":
      return held.how === "turn" ? `Sent ${files} when the turn ended.` : `Sent ${files}.`;
    case "carried":
      return `${files} will go when the session starts again.`;
    case "refused":
      return `${files} couldn't be sent: ${held.reason}.`;
  }
}

/** The note the agent reads beside a held message: when it was written, and when it went. */
export function heldNote(writtenAt: string, how: HeldHow): string {
  const at = `${new Date(writtenAt).toISOString().slice(11, 16)} UTC`;
  return how === "turn" ? `(written at ${at}, sent when your turn ended)` : `(written at ${at}, sent as this session started)`;
}
