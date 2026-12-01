import { redactText } from "./redaction";
import { currentRules } from "./redaction-rules";
import { cutStartError } from "./role-start-failures";
import { lostConversation } from "./start-failure";

/** A failed start's words where Claude Code no longer has the conversation it was to resume (AFK-2212). */
export const LOST_CONVERSATION = "Claude Code no longer has its conversation";

/**
 * A failed start's error as afk may say it outside the session (AFK-12302):
 * its first line, cut before what a parser quotes after its first `: `
 * (`cutStartError`), with afk's redaction rules run over it. Every writer
 * that logs or stores a start's error, or tells it to another session,
 * takes it through here; an in-process decider that writes nothing, such as
 * `isOpenBaoOutage` or `lostConversation`, reads the raw words. A lost
 * conversation, which the cut would leave as "No conversation found with
 * session ID", is said in afk's own words.
 */
export async function startErrorWords(why: string): Promise<string> {
  if (lostConversation(why)) return LOST_CONVERSATION;
  return redactText(cutStartError(why), await currentRules()).text;
}
