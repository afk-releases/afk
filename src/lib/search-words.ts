/** A search box's words (AFK-221): lower-cased, blanks dropped. Every one must be found for a row to match. */
export function searchWords(query: string | undefined): string[] {
  return (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}
