import { amendmentsByIds, replacedSince } from "./store/bound/amendments";
import { deferredBatch, joinInboxItem, listOpenDeferredQuestions, openDeferredQuestionsOfSession, settledDeferredQuestionsSince } from "./store/bound/deferred-questions";
import { sessionsByIds } from "./store/bound/sessions";
import { askerKey } from "./store/inbox-cutover";
import { askerWithdrew } from "./inbox/questions";
import { INBOX_REPLACE_MS, type InboxItem } from "./domain/activity";
import { placedCommand, type DeferredQuestion } from "./domain/cards";
import { isRoleJob } from "./domain/sessions";

/**
 * The items a newly arrived one stands in for (AFK-13479), most likely
 * first: an amendment's, each amendment a redraft replaced on its trust
 * todo, or refused because its document moved (AFK-14537), or a set
 * member's, within `INBOX_REPLACE_MS` before it was drafted; a question's,
 * its own key, where its asker withdrew a question within `INBOX_REPLACE_MS`
 * before this batch, then the key of each question another session of the
 * same role withdrew in that time naming one of this item's as its
 * re-placing (AFK-14537). None for any other kind. The push tick asks only
 * when an item arrives, so the Inbox's own read costs nothing.
 */
export async function replacedKeys(item: InboxItem): Promise<string[]> {
  if (item.kind === "amendment") return redrafted(item);
  if (item.kind !== "question") return [];
  const settled = (await settledDeferredQuestionsSince(new Date(Date.parse(item.at) - INBOX_REPLACE_MS).toISOString())).filter(askerWithdrew);
  const again = settled.some((q) => askerKey(q) === item.key) ? [item.key] : [];
  return [...again, ...(await rePlaced(item, settled.filter((q) => askerKey(q) !== item.key)))];
}

async function redrafted(item: InboxItem): Promise<string[]> {
  const ids = item.amendment?.set?.map((m) => m.id) ?? [item.key.slice("amendment:".length)];
  const members = [...(await amendmentsByIds(ids)).values()];
  if (members.length === 0) return [];
  const drafted = Math.min(...members.map((m) => Date.parse(m.createdAt)));
  const since = new Date(drafted - INBOX_REPLACE_MS).toISOString();
  return (await replacedSince(members.map((m) => m.trustTodoId), since)).map((id) => `amendment:${id}`);
}

/**
 * The keys of the questions withdrawn by another session of this item's
 * role, on its product, whose withdrawal names one of this item's open
 * questions by its id or a prefix of 8 characters or more ("Re-placed as
 * 33d12d81").
 */
async function rePlaced(item: InboxItem, withdrawn: DeferredQuestion[]): Promise<string[]> {
  const asker = item.question?.sessionId;
  if (!asker || withdrawn.length === 0) return [];
  const open = (await openDeferredQuestionsOfSession(asker)).filter((q) => askerKey(q) === item.key);
  const named = withdrawn.filter((w) => namesOneOf(w.withdrawnReason ?? "", open.map((q) => q.id)));
  if (named.length === 0) return [];
  const sessions = await sessionsByIds([asker, ...named.map((w) => w.sessionId)]);
  const keys = named.filter((w) => open.some((q) => rePlaces(w, q, sessions))).map(askerKey);
  return [...new Set(keys)];
}

/**
 * Stand the question a withdrawal names as its re-placing in the withdrawn
 * one's Inbox item (AFK-14540), while that item still lists another open
 * question: the re-placing sits there from now on, under its key, so it
 * never arrives as a second item. Its batch goes with it. Where the item
 * has gone, nothing moves, and the push tick's take-over (`rePlaced`)
 * stands. The re-placing must be asked within `INBOX_REPLACE_MS` before
 * the withdrawal, by another session of the same role (`rePlaces`). The
 * keys of the questions it moved.
 */
export async function joinReplaced(withdrawn: DeferredQuestion, reason: string, now = new Date()): Promise<string[]> {
  if (!joinable(withdrawn)) return [];
  const key = askerKey(withdrawn);
  const open = (await listOpenDeferredQuestions(withdrawn.productId!)).filter((q) => q.id !== withdrawn.id);
  if (!open.some((q) => askerKey(q) === key)) return [];
  const settled = { ...withdrawn, withdrawnReason: reason };
  const moved: string[] = [];
  for (const q of await rePlacingsOf(settled, open, now.getTime() - INBOX_REPLACE_MS)) {
    const batch = q.batchId ? (await deferredBatch(q.batchId)).filter((b) => !b.answeredAt && !b.withdrawnAt) : [q];
    for (const b of batch) if (await joinInboxItem(b.id, key)) moved.push(b.id);
  }
  return moved;
}

/** A role's own question on a product, which a re-placing can join: never a Do's, nor a command placed for its asker. */
function joinable(q: DeferredQuestion): boolean {
  return !!q.productId && !q.todoId && !placedCommand(q);
}

/** The open questions asked since `since` in another item that this withdrawal names as its re-placing (`rePlaces`). */
async function rePlacingsOf(withdrawn: DeferredQuestion, open: DeferredQuestion[], since: number): Promise<DeferredQuestion[]> {
  const key = askerKey(withdrawn);
  const named = open.filter((q) => joinable(q) && askerKey(q) !== key && Date.parse(q.createdAt) >= since);
  if (named.length === 0) return [];
  const sessions = await sessionsByIds([withdrawn.sessionId, ...named.map((q) => q.sessionId)]);
  return named.filter((q) => rePlaces(withdrawn, q, sessions));
}

/**
 * Whether a withdrawal names `placed` as its re-placing (AFK-14537): asked
 * by another session of the withdrawn question's role, on its product,
 * and named in the withdrawal's words by its id. The one test both the
 * push tick's take-over and `joinReplaced` keep to.
 */
function rePlaces(
  withdrawn: Pick<DeferredQuestion, "sessionId" | "productId" | "withdrawnReason">,
  placed: Pick<DeferredQuestion, "id" | "sessionId" | "productId">,
  sessions: Map<string, { job?: string | null }>,
): boolean {
  const job = sessions.get(placed.sessionId)?.job;
  if (!isRoleJob(job) || withdrawn.sessionId === placed.sessionId) return false;
  return sessions.get(withdrawn.sessionId)?.job === job && withdrawn.productId === placed.productId && namesOneOf(withdrawn.withdrawnReason ?? "", [placed.id]);
}

/** Whether a withdrawal's words name one of these question ids, whole or by a prefix of 8 characters or more. */
function namesOneOf(reason: string, ids: string[]): boolean {
  const tokens = reason.toLowerCase().match(/[0-9a-f][0-9a-f-]{7,}/g) ?? [];
  return tokens.some((t) => ids.some((id) => id.toLowerCase().startsWith(t)));
}
