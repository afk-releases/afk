/**
 * Claude Code's own cancels, read as nobody's decision (AFK-1497).
 *
 * Claude Code cancels a tool call on its own when it ends a turn's tool batch
 * to deliver a message, most often a background task's notification. It
 * picks the cancelled call's text in one small function: `permission-stop`
 * gets its own, `interrupt` gets "Nothing refused it; re-run it if still
 * needed" only behind the server-side flag `tengu_fizzy_grove`, which is off,
 * and every other cause gets `PHANTOM_CANCEL_TEXT`. It tells the model the
 * user declined and to STOP. No person did anything, and every session took
 * it literally: 15 times from 13 to 19 Oct 2026, five of them as a "go on?"
 * card to the user (AFK-1483). afk cannot switch the flag on, so the session
 * manager tells the session itself, as a platform message the moment it sees
 * one, and records each as a `phantom_cancel` event.
 *
 * No hook can say it beside the result: the cancel is written on a turn whose
 * abort signal is already raised, before any PostToolUse or
 * PostToolUseFailure hook, and PostToolBatch hooks are cancelled on abort
 * (read in CLI 2.1.296's binary).
 *
 * Recognised by the text as well as the kind, so the correction stops by
 * itself once Claude Code says something truer. The cancels that already say
 * "Nobody refused it" (an approval that expired, or was overtaken by a
 * message) are left alone, as are a person's No (`user-rejected`) and Esc or
 * Stop (`interrupted`). AFK-1498 removes all of this once the sentence is
 * gone from the record.
 */

/** The sentence, as CLI 2.1.296 to 2.1.303 write it. */
export const PHANTOM_CANCEL_TEXT =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";

/** The event each one is recorded as. */
export const PHANTOM_CANCEL_EVENT = "phantom_cancel";

interface ResultMeta {
  id?: unknown;
  non_execution_kind?: unknown;
  permission_decision?: unknown;
}

/** A tool result's content as text: a string, or its text blocks joined. */
function contentText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content
    .filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

/**
 * The tool_use ids of the calls an SDK message says Claude Code cancelled on
 * its own: a main-thread user message's tool results with exactly
 * `PHANTOM_CANCEL_TEXT`, which its `tool_result_meta` marks `cancelled` with
 * no permission decision. A subagent's are its own conversation's, and left
 * to it.
 */
export function phantomCancels(message: unknown): string[] {
  const m = message as {
    type?: unknown;
    parent_tool_use_id?: unknown;
    message?: { content?: unknown };
    tool_result_meta?: unknown;
  } | null;
  if (m?.type !== "user" || m.parent_tool_use_id) return [];
  const content = m.message?.content;
  if (!Array.isArray(content)) return [];
  const meta = Array.isArray(m.tool_result_meta) ? (m.tool_result_meta as ResultMeta[]) : [];
  return content.flatMap((block: { type?: unknown; tool_use_id?: unknown; content?: unknown }) => {
    if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") return [];
    if (contentText(block.content) !== PHANTOM_CANCEL_TEXT) return [];
    const its = meta.find((x) => x?.id === block.tool_use_id);
    if (its?.non_execution_kind !== "cancelled" || its.permission_decision != null) return [];
    return [block.tool_use_id];
  });
}
