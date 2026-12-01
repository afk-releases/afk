import { dayOfKey } from "../board-calendar";
import type { InboxItem } from "../domain/activity";
import { currentResetAsks, type KeptResetAsk } from "../reset-asks-board";
import { resetWords } from "../usage-limit";
import { fresh, type InboxReader } from "./shared";

/**
 * Each subscription whose holder afk asks to use a Claude reset (AFK-10638),
 * from the asks the sweep's tick keeps (`reset-asks.ts`): the account's own
 * item, from its account as *Out of usage* is, reaching its holder, or the
 * Admins where it has none (`inbox-address.ts`). "Use one now" stands while
 * its week is used up and its pool's guard, counting no resets, would hold;
 * "use it today" on the resets' last usable day. Each leaves when its ask
 * does, and History keeps the row it arrived with.
 */

/** Its subject, as the Inbox row, the pane's head and the tab say it. */
export function resetSubject(ask: Pick<KeptResetAsk, "accountName" | "when" | "weekResetsAt">, now: number): string {
  if (ask.when === "today") return `Use ${ask.accountName}'s reset today: the offer ends after today`;
  return `Use a reset on ${ask.accountName} now: the week is used up until ${ask.weekResetsAt ? resetWords(ask.weekResetsAt, now) : "it resets"}`;
}

/** Its snippet: the work that waits, where the guard holds even counting resets, else what a press gives back. */
export function resetSnippet(ask: Pick<KeptResetAsk, "when" | "holds" | "waiting" | "percent">): string {
  if (ask.when === "now" && ask.holds && ask.waiting.length > 0) {
    return ask.waiting.length === 1 ? "1 new start waiting" : `${ask.waiting.length} new starts waiting`;
  }
  return `gives back ${ask.percent}% of a week`;
}

async function resetItems(now: Date): Promise<InboxItem[]> {
  return (await currentResetAsks(now.getTime())).map((ask): InboxItem => {
    const subject = resetSubject(ask, now.getTime());
    // The last day's item arrives as the day starts; a use-now item when the tick first read it.
    const at = ask.when === "today" ? (dayOfKey(ask.until)?.toISOString() ?? ask.since) : ask.since;
    return {
      ...fresh(),
      key: ask.when === "today" ? `reset:${ask.accountId}:today` : `reset:${ask.accountId}`,
      kind: "reset",
      ref: null,
      title: subject,
      product: null,
      client: null,
      from: { lead: ask.accountName, trail: "model account" },
      subject,
      snippet: resetSnippet(ask),
      at,
      reset: {
        accountId: ask.accountId,
        accountName: ask.accountName,
        holder: ask.holder,
        when: ask.when,
        weekResetsAt: ask.weekResetsAt,
        percent: ask.percent,
        held: ask.held,
        until: ask.until,
        holds: ask.when === "now" && ask.holds,
        waiting: ask.when === "now" && ask.holds ? ask.waiting : [],
      },
    };
  });
}

/** Each subscription's reset to use (AFK-10638): it leaves with its ask, and History keeps the row it arrived with. */
export const resetReader: InboxReader = {
  open: async (ctx) => resetItems(ctx.now),
  settled: null,
};
