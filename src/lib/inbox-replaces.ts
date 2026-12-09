import { amendmentsByIds, supersededSince } from "./store/bound/amendments";
import { settledDeferredQuestionsSince } from "./store/bound/deferred-questions";
import { askerKey } from "./store/inbox-cutover";
import { askerWithdrew } from "./inbox/questions";
import { INBOX_REPLACE_MS, type InboxItem } from "./domain/activity";

/**
 * The items a newly arrived one stands in for (AFK-13479), most likely
 * first: an amendment's, each amendment a redraft replaced on its trust
 * todo, or a set member's, within `INBOX_REPLACE_MS` before it was drafted; a
 * question's, its own key, where its asker withdrew a question within
 * `INBOX_REPLACE_MS` before this batch. None for any other kind. The push tick
 * asks only when an item arrives, so the Inbox's own read costs nothing.
 */
export async function replacedKeys(item: InboxItem): Promise<string[]> {
  if (item.kind === "amendment") return redrafted(item);
  if (item.kind === "question") return (await askedAgain(item)) ? [item.key] : [];
  return [];
}

async function redrafted(item: InboxItem): Promise<string[]> {
  const ids = item.amendment?.set?.map((m) => m.id) ?? [item.key.slice("amendment:".length)];
  const members = [...(await amendmentsByIds(ids)).values()];
  if (members.length === 0) return [];
  const drafted = Math.min(...members.map((m) => Date.parse(m.createdAt)));
  const since = new Date(drafted - INBOX_REPLACE_MS).toISOString();
  return (await supersededSince(members.map((m) => m.trustTodoId), since)).map((id) => `amendment:${id}`);
}

/** Whether its asker withdrew a question within `INBOX_REPLACE_MS` before this batch, or since. */
async function askedAgain(item: InboxItem): Promise<boolean> {
  const settled = await settledDeferredQuestionsSince(new Date(Date.parse(item.at) - INBOX_REPLACE_MS).toISOString());
  return settled.some((q) => askerKey(q) === item.key && askerWithdrew(q));
}
