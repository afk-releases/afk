import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";

/** How long ago, in the app's one relative-time vocabulary: below `SessionChrome.tsx` and the screens it draws, so neither loads the other for it (AFK-5217). */
export function relativeTime(iso: string): string {
  // date-fns strict long-form ("21 days ago", "1 month ago"), never the
  // hedged "about …" — the app's one relative-time vocabulary. See ADR
  // 0001: the hand-rolled ladder and the design pass's compact tokens
  // ("3w ago") were both considered and rejected, so neither belongs back.
  if (Date.now() - new Date(iso).getTime() < 60000) return "just now";
  return formatDistanceToNowStrict(new Date(iso), { addSuffix: true });
}
