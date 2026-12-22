import { type HarnessSession, isLiveStatus } from "./domain/sessions";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { outsideCall } from "./call-via";
import { answerLostAsks, type LostCall, putBackLostAsks, putBackLostCalls, takeLostCalls } from "./lost-calls";
import { toldInFor } from "./owed-answers";
import { reachRun } from "./reach-run";
import { outsideRequest } from "./request-note";
import { redactText } from "./redaction";
import { currentRules } from "./redaction-rules";
import { isReviving } from "./revives-in-flight";
import { markDoMessageTold, saveDoMessage } from "./store/bound/do-messages";
import { getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import type { DoMessage } from "./store/do-messages";
import type { PlatformText } from "./platform-text";
import { type KeptAnswer, keptAnswerWords, type LostCallText, lostCallMessage, lostCallsWords, savedDoMessage } from "./wakes";

/**
 * Telling a revived session what the calls to afk's own tools its loss cut
 * off came to (AFK-14080): those finished by the revive in its words, and
 * those that finish later as a message of their own. `lost-calls.ts` holds
 * the calls; this says them.
 */

/**
 * How much of one lost call's answer its words carry, in characters: the
 * head, the cut marked. The words go into a prompt, where the whole of each
 * is in the session's context at once, beside the words of the loss and
 * whatever else the revive is owed, where a tool result could have run to
 * Claude Code's 25,000 tokens (`MAX_MCP_OUTPUT_TOKENS`' default), about
 * 100,000 characters. 16,000 characters, about 4,000 tokens at four a
 * token, is 2% of a 200,000-token context, so even the few calls a turn runs
 * at once leave the revive's room for its work, and it holds whole every
 * refusal a gate writes and every wait's or rest's answer, the readings a
 * lost call is told for, which run to a few thousand. A long read cut here
 * is read again by asking for it.
 */
export const LOST_CALL_TEXT_MAX = 16_000;

/** What a session records when it is told a lost call's answer later (AFK-14080). */
export const LOST_CALL_EVENT = "lost_call_told";

/** An answer's text: its text blocks joined, any other block named; an RPC error's message. */
function answerText(answer: unknown): { text: string; error: boolean } {
  const a = answer as { result?: { content?: unknown; isError?: unknown }; error?: { message?: unknown } } | null;
  if (!a?.result) return { text: typeof a?.error?.message === "string" ? a.error.message : "no answer", error: true };
  const blocks = Array.isArray(a.result.content) ? (a.result.content as { type?: unknown; text?: unknown }[]) : [];
  const text = blocks.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : `(a block of type ${String(b?.type)})`)).join("\n");
  return { text, error: a.result.isError === true };
}

/** Whether a parked `wait_for`'s answer says it waits on a Verify round. */
function opensRound(call: LostCall, text: string): boolean {
  if (!call.parked || !call.name.endsWith("__wait_for")) return false;
  try {
    return (JSON.parse(text) as { on?: { kind?: unknown } }).on?.kind === "verify";
  } catch {
    return false;
  }
}

/** A lost call as its words read it: its answer redacted by the rules as they are now, and capped at {@link LOST_CALL_TEXT_MAX}. */
export async function lostCallText(call: LostCall): Promise<LostCallText> {
  const { text, error } = answerText(call.answer);
  const redacted = redactText(text, await currentRules()).text;
  const capped = redacted.length <= LOST_CALL_TEXT_MAX ? redacted : `${redacted.slice(0, LOST_CALL_TEXT_MAX)}… (cut at ${LOST_CALL_TEXT_MAX} characters of ${redacted.length})`;
  return { name: call.name, text: capped, error, parked: call.parked, round: opensRound(call, text), ...(call.kept ? { kept: true } : {}) };
}

/**
 * A holder's answer, kept for a session away (AFK-14810), told as what the
 * session's lost `ask_questions` came to: by the revive's words where the
 * revive is still to come, and as a message where it took the call.
 * Only a lost ask of every one of `items`' questions takes it (AFK-14816).
 * Outside the holder's own call and request (rule 2.44), since the tell is
 * the asker's. Whether a lost ask was there to take it.
 */
export function keptForLostAsk(sessionId: string, holder: string, items: readonly KeptAnswer[], unanswered: readonly string[]): boolean {
  const answer = { jsonrpc: "2.0", result: { content: [{ type: "text", text: keptAnswerWords(holder, items, unanswered) }] } };
  return outsideCall(() => outsideRequest(() => answerLostAsks(sessionId, answer, items.map((item) => item.question))));
}

/**
 * What a revive says of the calls the session's lost lives had out, taken
 * as its words are built: `words` for the revive to carry, empty where
 * nothing was lost, `parked` where a finished one parked the session, so
 * the revive ends its first turn as that park would have, and `putBack`,
 * which holds the finished ones and the lost asks again where the revive
 * never came up. A lost `ask_questions` still running is told to be asked
 * again (AFK-14816); any other call still running is told by
 * {@link tellLostCall} once it finishes.
 */
export async function lostAtRevive(sessionId: string): Promise<{ words: string; parked: boolean; putBack: () => void }> {
  const { finished, running, askAgain } = takeLostCalls(sessionId, (call) => {
    void tellLostCall(sessionId, call).catch((e) => log.error("lost-calls", `could not tell session ${sessionId} what ${call.name} came to`, e));
  });
  const texts = await Promise.all(finished.map(lostCallText));
  const putBack = () => {
    putBackLostCalls(sessionId, finished);
    putBackLostAsks(sessionId, askAgain);
  };
  return { words: lostCallsWords(texts, running, askAgain.map((a) => a.name)), parked: finished.some((c) => c.parked), putBack };
}

/**
 * Tell a session a lost call's answer once afk's server finishes it after
 * the revive (AFK-14080). A Do's words are saved for its todo first, so
 * where it isn't live to hear them, or never takes them, its next revive
 * tells them, and never stamped due: a park the call made waits for what it
 * named, a Verify's verdict included, rather than a revive for this. Any
 * other session hears it only while live, or once the revive bringing it
 * back is up. Where the call parked the session, the live one ends at this
 * turn's end, once the words have reached it.
 */
export async function tellLostCall(sessionId: string, call: LostCall): Promise<void> {
  const record = await getSession(sessionId);
  if (!record) return;
  const text = await lostCallText(call);
  const message = lostCallMessage(text);
  const event = { type: LOST_CALL_EVENT, payload: { name: call.name, parked: call.parked, round: text.round } };
  const saved = await savedForDo(record, message, event);
  if (!isLiveStatus(liveSessions.get(sessionId)?.status ?? "ended") && !isReviving(sessionId)) {
    if (!saved) log.info("lost-calls", `session ${sessionId} is not live to hear what ${call.name} came to, so nobody is told`);
    return;
  }
  const reached = await reachRun.reach({ session: record }, async (to) => (saved && to.live ? await toldSaved(saved, to.record.id, to.live.id) : [{ message, event }]), {
    ifLive: "tell",
    standIn: "none",
    byHand: "refuse",
    needs: "resumable",
  });
  if (call.parked && "told" in reached) reached.told.endAfterTurn();
}

/** A Do's lost call's words saved for its open todo, so its next revive tells them where nothing live hears them; null for any other session. */
async function savedForDo(record: HarnessSession, message: PlatformText, event: { type: string; payload: unknown }): Promise<DoMessage | null> {
  if (record.altitude !== "todo" || record.mode !== "do") return null;
  const todo = await getTodo(record.attachId);
  return todo?.state === "open" ? await saveDoMessage(todo.id, null, message, event) : null;
}

/** A saved word claimed told to the live Do, as `tellAsker`'s kept word is (AFK-10898): nothing where another tell claimed it first. */
async function toldSaved(saved: DoMessage, to: string, live: string) {
  const toldIn = toldInFor(live);
  if (!(await markDoMessageTold(saved.id, to, toldIn))) return [];
  return [{ message: savedDoMessage(saved), event: saved.event, saved: [saved], toldIn }];
}
