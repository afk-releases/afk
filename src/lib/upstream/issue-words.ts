/**
 * What afk says about a linked todo's issue (AFK-2656): where the issue is,
 * the one follow-up comment afk posts on it, the card that tells the owner
 * of the work that needs it of a reply no session heard, and the lines a
 * silence or a pause puts on the team's Inbox item (AFK-14305). `where`
 * names the product and its tracker, `Payments API's Jira`, since a
 * session's words say which tracker; the item names the team.
 */

/** Where an issue is, as its lines say it: `Payments API's Jira`. */
export function issueWhere(productName: string, toolName: string): string {
  return `${productName}'s ${toolName}`;
}

/** The answers on a card telling the owner of the work that the team replied. */
export const TEAM_ANSWERS = { take: "I'll take it up with the team", leave: "Leave it waiting" } as const;

/**
 * The one comment afk posts on its own issue, once the agreement's days
 * pass without a reply. It names no person, as the footer doesn't, and says
 * afk asks nothing more there.
 */
export function followUpComment(days: number, workProduct: string | null): string {
  const who = workProduct ? `The people working on ${workProduct}` : "The people afk works for";
  return `No reply here in ${days} days, so afk asks once: is this something your team will take on? afk won't ask again on this issue. ${who} will take it up with you from here.`;
}

/** One piece of waiting work, as a card names it: the managed todo and the linked todo it needs. */
export interface WaitingWork {
  workRef: string;
  workTitle: string;
  linkedRef: string;
  key: string;
}

/**
 * The line on a linked issue's row on the team's Inbox item once afk's one
 * follow-up drew no reply either (AFK-14305), in place of the card each
 * owner of the waiting work used to get.
 */
export function noReplyLine(days: number): string {
  return `No reply in ${days} ${days === 1 ? "day" : "days"} since afk followed up once, so afk says nothing more there`;
}

/** The team's own line on its Inbox item while it pauses afk with its stop label (AFK-14305), in place of a card to each owner. */
export function pausedLine(o: { productName: string; day: string }): string {
  return `Paused afk on ${o.productName} on ${o.day}: afk files, comments and writes nothing in their tools until they take the stop label off`;
}

/**
 * The card to an owner when the team replied and no session of the work could
 * hear it. Their words are quoted as the tracker gave them, except on a
 * restricted issue, whose words stay where only those it names see them: the
 * card then says only that there is a reply.
 */
export function replyCard(o: { where: string; author: string; body: string; restricted: boolean; item: WaitingWork }): { header: string; question: string } {
  const words = o.restricted
    ? `It is a restricted issue, so its words stay in ${o.where}, where only those it names read them.`
    : `Their words, as the tracker gave them:\n\n> ${o.body.replace(/\n/g, "\n> ")}`;
  return {
    header: "Reply upstream",
    question: `${o.author} replied on ${o.item.key} in ${o.where}, which ${o.item.linkedRef} stands for, and no session working on ${o.item.workRef} could hear it. ${words}\n\nTake it up with the team, or leave it waiting.`,
  };
}
