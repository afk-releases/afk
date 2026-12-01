import type { Todo } from "./domain/todos";
import { restAtLabel } from "./rest";
import { waitKind } from "./wait-kinds";

/**
 * A parked Do whose answers are saved and queued for a slot (AFK-626): since
 * AFK-589 an answer to a parked Do stamps it due and waits for the ready
 * sweep to revive it inside the caps, so the session view and the board both
 * say so, and why it is still waiting. Pure — why it waits is the hold
 * `admission.ts` decides (AFK-1111), said by its `holdLine`.
 *
 * Since AFK-775 every parked Do whose wait is over is queued the same way —
 * its clock come, its todo closed, its wait met — and its card leads with
 * what happened (`queuedLead`) where an answer's leads with the answers.
 *
 * The copy keeps "sweep", "sitting" and "due" out (UX standard).
 */

/**
 * The hold reason, as Ready's other holds read, for work waiting on an
 * account its owner may use (AFK-1053, `account-holder.ts`). Here rather
 * than there: this module is in the browser's bundle, and `account-holder.ts`
 * reaches the store.
 */
export const ACCOUNT_HOLD = "needs an account its owner may use";

/**
 * Who wrote the messages saved for a parked Do (AFK-1649), as its card's
 * lead: each peer by the last segment of its session name, its ref. Null
 * where only the platform wrote, whose word leaves the lead to the wait.
 */
export function savedMessagesLead(senders: (string | null)[]): string | null {
  const peers = senders.filter((s): s is string => s !== null).map((s) => s.split("/").at(-1) || s);
  if (peers.length === 0) return null;
  const distinct = [...new Set(peers)];
  if (distinct.length === 1) return `${distinct[0]}'s ${peers.length === 1 ? "message" : "messages"} saved`;
  if (distinct.length === 2) return `${distinct[0]}'s and ${distinct[1]}'s messages saved`;
  return `Messages from ${distinct[0]} and ${distinct.length - 1} others saved`;
}

/** The senders' lead shortened to a count, "3 messages saved", where the whole one won't fit (AFK-5119). */
export function savedMessagesShort(senders: (string | null)[]): string | null {
  const peers = senders.filter((s) => s !== null).length;
  return peers === 0 ? null : `${peers} ${peers === 1 ? "message" : "messages"} saved`;
}

/**
 * The most characters Line 3 holds in its two lines on a card at the 216px
 * column floor (AFK-5119): measured in Geist at 11px across a 190px line,
 * the shortest of the senders' leads joined to a landing's or a Verify's
 * line that took a third line was 66 characters.
 */
export const LINE3_CHARS = 62;

/**
 * A card's Line 3 led by whose messages are saved for its parked Do
 * (AFK-5119): "AFK-5118's message saved · 2 ahead on afk · starts in about
 * 40 min". Where that passes Line 3's two lines, `shorter` (the line without
 * its *starts in about …*) goes first, then the lead shortens to a count.
 */
export function savedLeadLine(senders: (string | null)[], line: string, shorter = line): string {
  const lead = savedMessagesLead(senders);
  if (!lead) return line;
  for (const joined of [`${lead} · ${line}`, `${lead} · ${shorter}`]) if (joined.length <= LINE3_CHARS) return joined;
  return `${savedMessagesShort(senders)} · ${shorter}`;
}

/** What `queuedCardLine` puts after the lead, which the lead is measured beside. */
const RESUMES = " · resumes when a slot is free";

/**
 * What a queued card leads with: what is over for it. Answers lead, as the
 * revive tells them first; then whose messages are saved (AFK-1649), in
 * place of a wait they ended. A landing or a Verify ends by itself, and a
 * message no longer ends it (AFK-5119), so there what met the wait leads
 * and the senders follow, shortened to a count where the line would pass
 * Line 3's two lines.
 */
export function queuedLead(
  todo: Pick<Todo, "restAt" | "waitOn">,
  owesAnswers: boolean,
  now = Date.now(),
  senders: (string | null)[] = [],
): string {
  if (owesAnswers) return "Answers saved";
  const saved = savedMessagesLead(senders);
  const wait = todo.waitOn ? waitKind(todo.waitOn).lead(todo.waitOn) : null;
  if (saved && wait && (todo.waitOn!.kind === "landing" || todo.waitOn!.kind === "verify")) {
    const whole = `${wait} · ${saved}`;
    return `${whole}${RESUMES}`.length <= LINE3_CHARS ? whole : `${wait} · ${savedMessagesShort(senders)}`;
  }
  if (saved) return saved;
  if (wait) return wait;
  return todo.restAt ? `rested until ${restAtLabel(todo.restAt, now)}` : "The wait is over";
}

/**
 * What holds a due card that the ready sweep passes over before admission
 * is asked (AFK-4059), said after its dash as admission's holds are: its
 * Verify still reading, another of its sessions still live, or the backoff
 * after a revive that didn't come up, with when it is tried again.
 */
export const VERIFY_READING = "the Verify is still reading the change";
export const SESSION_STILL_LIVE = "the last session is still ending";
export function backoffLine(why: string | null, retryAt: string): string {
  const said = why?.replace(/^didn't start · /, "") ?? null;
  return `the last start didn't come up${said ? ` (${said})` : ""}, and it is tried again at ${retryAt}`;
}

/** The board card's line. */
export function queuedCardLine(reason: string, lead = "Answers saved"): string {
  return `${lead}${RESUMES} — ${reason}`;
}

/** The session view's line, where the stored card was. */
export function queuedSessionLine(reason: string): string {
  return `Your answers are saved. This session resumes with them when a slot is free — ${reason}.`;
}

/**
 * The needs a held card resumes behind (AFK-2787), and the verb that agrees
 * with them: three by ref, and past three the first two and how many more.
 */
export function onceClosed(refs: string[]): string {
  const named =
    refs.length === 1
      ? refs[0]
      : refs.length <= 3
        ? `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`
        : `${refs.slice(0, 2).join(", ")} and ${refs.length - 2} more`;
  return `once ${named} ${refs.length === 1 ? "closes" : "close"}`;
}

/**
 * A parked Do whose wait is over but a need holds (AFK-2787): since AFK-1921
 * an open need written since its card went on Activity holds its revive
 * whatever met its wait, so a slot coming free resumes nothing. The card
 * names the needs rather than the slot.
 */
export function heldCardLine(refs: string[], lead: string): string {
  return `${lead} · resumes ${onceClosed(refs)}`;
}
