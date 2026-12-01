/**
 * What afk says about a linked todo's issue (AFK-2656): where the issue is,
 * the one follow-up comment afk posts on it, and the cards that tell the
 * owner of the work that needs it. afk records no team name, so the words
 * name the product and its tracker: `Payments API's Jira`.
 */

/** Where an issue is, as its lines say it: `Payments API's Jira`. */
export function issueWhere(productName: string, toolName: string): string {
  return `${productName}'s ${toolName}`;
}

/** The answers on a card telling the owner of the work that the team went quiet or paused afk. */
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

function workLines(items: readonly WaitingWork[]): string {
  return items.map((i) => `- ${i.workRef}, *${i.workTitle}*, needs ${i.linkedRef} (${i.key})`).join("\n");
}

/** The card to an owner when the team's stop label pauses afk: one per owner, naming all their waiting work. */
export function pauseCard(o: { where: string; label: string; key: string; items: readonly WaitingWork[] }): { header: string; question: string } {
  return {
    header: "Team paused afk",
    question: `The team behind ${o.where} added the label ${o.label} to ${o.key}, afk's issue there, which pauses afk: it files, comments and writes nothing in that team's tools until they take the label off. This work of yours waits on them:\n\n${workLines(o.items)}\n\nTake it up with the team, or leave it waiting.`,
  };
}

/** The card to an owner once afk's one follow-up drew no reply either: after it, afk says nothing more upstream. */
export function silenceCard(o: { where: string; days: number; item: WaitingWork }): { header: string; question: string } {
  return {
    header: "No reply upstream",
    question: `${o.item.key} in ${o.where}, which ${o.item.linkedRef} stands for, has had no reply in ${o.days} days since afk's one follow-up, so afk says nothing more there. ${o.item.workRef}, *${o.item.workTitle}*, needs it.\n\nTake it up with the team, or leave it waiting.`,
  };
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
