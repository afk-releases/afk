import { amendmentsByIds, replacedSince } from "./store/bound/amendments";
import { openDeferredQuestionsOfSession, settledDeferredQuestionsSince } from "./store/bound/deferred-questions";
import { sessionsByIds } from "./store/bound/sessions";
import { askerKey } from "./store/inbox-cutover";
import { askerWithdrew } from "./inbox/questions";
import { INBOX_REPLACE_MS, type InboxItem } from "./domain/activity";
import type { DeferredQuestion } from "./domain/cards";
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
  const ids = (await openDeferredQuestionsOfSession(asker)).filter((q) => askerKey(q) === item.key).map((q) => q.id);
  const naming = withdrawn.filter((w) => namesOneOf(w.withdrawnReason ?? "", ids));
  if (naming.length === 0) return [];
  const sessions = await sessionsByIds([asker, ...naming.map((w) => w.sessionId)]);
  const job = sessions.get(asker)?.job;
  if (!isRoleJob(job)) return [];
  const product = item.product?.id ?? null;
  const keys = naming.filter((w) => sessions.get(w.sessionId)?.job === job && w.productId === product).map(askerKey);
  return [...new Set(keys)];
}

/** Whether a withdrawal's words name one of these question ids, whole or by a prefix of 8 characters or more. */
function namesOneOf(reason: string, ids: string[]): boolean {
  const tokens = reason.toLowerCase().match(/[0-9a-f][0-9a-f-]{7,}/g) ?? [];
  return tokens.some((t) => ids.some((id) => id.toLowerCase().startsWith(t)));
}
