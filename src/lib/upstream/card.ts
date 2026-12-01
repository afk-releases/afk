import type { CardVerdict } from "../stored-card";

/**
 * An issue afk would file in a public tracker (AFK-2655), as its card draws
 * it: the unmanaged product, the tracker and place, the work it is for, and
 * the issue word for word, footer and fields included.
 */
export interface UpstreamCard {
  kind: "upstream-issue";
  product: string;
  tracker: string;
  for: string | null;
  title: string;
  body: string;
  fields: Record<string, string>;
}

/** How an issue for a public tracker waits on a person, parked on the filing session's permission slot, so whoever steers that session's work answers it. A surface without it files none there. */
export type ApproveUpstreamCard = (card: UpstreamCard) => Promise<CardVerdict>;
