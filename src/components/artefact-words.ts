import { momentDayWords } from "@/lib/moment-words";

/**
 * A refusal or failure on the artefact screens as a full sentence (AFK-14973):
 * a capital first, unless it opens with afk's own name, which is always lower
 * case, and a stop last.
 */
export function sentence(words: string): string {
  const text = words.trim();
  if (!text) return text;
  const opened = /^afk\b/.test(text) ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  return /[.!?…]$/.test(opened) ? opened : `${opened}.`;
}

/** Whose edit made in Confluence, and of which day, as the Confluence edit row, Show the edit and Publish's warning name it: "Priya Shah’s edit of 20 Dec 2026". */
export const whoseEdit = (e: { by: string | null; at: string | null }) => `${e.by ?? "Someone"}’s edit${e.at ? ` of ${momentDayWords(e.at)}` : ""}`;
