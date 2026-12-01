/**
 * What a session's events carry, as the store keeps them (AFK-8887, in the
 * model so the store reads them without reaching above itself): a stored
 * attachment, and what one event is to the pruner of dead stream deltas
 * (`delta-prune.ts`, AFK-503).
 */

/**
 * The key a runner stamps on each `init` its CLI says (AFK-9520): one minted
 * at each spawn, so the server can tell a new turn of the same process from a
 * new process. Claude Code's own `messaging_socket_path` says the same where
 * it is there, but its `init` in a cell pod carries none. Here so the store
 * reads it by the runner's own name (`lastTaskLevel`).
 */
export const CLI_PROCESS_FIELD = "afk_cli_process";

/**
 * Whether a CLI's message says it began a request (AFK-9860): an `sdk`
 * `system` `status: requesting`, written with what it had been told in hand.
 * Claude Code writes one at every request, and Kiro's engine one at every
 * turn (AFK-9960). What a Do was told before it is heard.
 */
export function beganRequest(message: unknown): boolean {
  const m = message as { type?: unknown; subtype?: unknown; status?: unknown } | null;
  return m?.type === "system" && m.subtype === "status" && m.status === "requesting";
}

/**
 * The subtype of the frame a runner writes as its engine takes a message
 * the hub named by a `uuid` (AFK-10649, `engine-taken.ts`): an sdk-shaped
 * `system` message, so a server from before stores it and draws nothing.
 */
export const TAKEN_SUBTYPE = "afk_taken";

/**
 * The uuid a stored message's frame names (AFK-10649), or null where it is
 * no frame: the engine's own word that the message the hub named so joined
 * its conversation, so what was told in it is heard.
 */
export function takenUuid(message: unknown): string | null {
  const m = message as { type?: unknown; subtype?: unknown; uuid?: unknown } | null;
  return m?.type === "system" && m.subtype === TAKEN_SUBTYPE && typeof m.uuid === "string" ? m.uuid : null;
}

/**
 * The calls a CLI's message returned a result for, not as an error
 * (AFK-10649): each `tool_result` block's `tool_use_id` in a `user`
 * message. What was told into one of those calls is heard.
 */
export function callsReturned(message: unknown): string[] {
  const m = message as { type?: unknown; message?: { content?: unknown } } | null;
  if (m?.type !== "user" || !Array.isArray(m.message?.content)) return [];
  return (m.message.content as { type?: unknown; tool_use_id?: unknown; is_error?: unknown }[])
    .filter((b) => b?.type === "tool_result" && typeof b.tool_use_id === "string" && b.is_error !== true)
    .map((b) => b.tool_use_id as string);
}

/**
 * A stored attachment as the transcript sees it — everything but the bytes,
 * which live in `session_attachments` and come back through
 * `/api/sessions/[id]/attachments/[attachmentId]`.
 */
export interface AttachmentRef {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}

/** What one event is to the pruner (`delta-prune.ts`, AFK-503); anything else is null and passes through. */
export type PruneMark = "delta" | "start" | "assistant" | "result";
