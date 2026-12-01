/* ---------- peer outcomes: how a SendMessage afk handled ended ---------- */

/**
 * afk's `SendMessage` hook delivers or saves a message itself and then denies
 * the CLI's call, since the CLI could only send it to nowhere: the deny's
 * reason is how the sender hears what happened. The CLI records every deny
 * as a failed tool result, so the transcript can only tell a message afk
 * delivered or saved from one it couldn't by the reason's opening words
 * (AFK-3994). Every reason that is not a failure opens with one of these,
 * and every reason in `peer-relay.ts` and `rest.ts` builds its text from
 * them, so the fold and the words can't drift apart. A failure opens
 * "Not delivered".
 *
 * Transcripts outlive the words, so an opening once written stays here even
 * after no reason uses it.
 */
export const PEER_DELIVERED = "Delivered — not an error.";
export const PEER_SAVED = "Saved — not an error";
export const PEER_PROBABLY_DELIVERED = "Probably delivered — not an error.";
/** Held for a finishing session's end, which the hook's deadline came before (AFK-4416). */
export const PEER_HELD = "Held — not an error.";

const SENT_OPENINGS = [PEER_DELIVERED, PEER_SAVED, PEER_PROBABLY_DELIVERED, PEER_HELD] as const;

/** The event a sender's session records when it is told its message to an ended role reached nobody (AFK-5298). */
export const PEER_MESSAGE_LOST_EVENT = "peer_message_lost";

/** The CLI's tool that afk's peer-message hook answers. */
export const PEER_MESSAGE_TOOL = "SendMessage";

/** Whether a `SendMessage` result that the CLI marked failed is one afk delivered or saved. */
export function peerMessageSent(tool: string, result: string | undefined): boolean {
  if (tool !== PEER_MESSAGE_TOOL || !result) return false;
  return SENT_OPENINGS.some((opening) => result.startsWith(opening));
}
