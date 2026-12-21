/**
 * How a search term's words are found in a document's text, as `search_docs`
 * reads them (AFK-10964) and `read_afk_docs` does over the release's copy
 * (AFK-14643): a term is its runs of ASCII letters and digits, matched in
 * order with only other characters between and a word's edge at each end, in
 * any case. A leaf, so the store's search and the release's copy read one
 * rule without either importing the other.
 */

/**
 * A term's runs of ASCII letters and digits, `AFK-8127` being `AFK` and
 * `8127`. Null for a term with no run, and for one with a non-ASCII letter
 * or digit, which is matched as its phrase alone.
 */
export function termRuns(term: string): string[] | null {
  if (/(?![\x00-\x7f])[\p{L}\p{N}]/u.test(term)) return null;
  return term.match(/[A-Za-z0-9]+/g);
}
