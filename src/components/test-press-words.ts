/**
 * Every word a press takes while a test runs, in order (AFK-14964): the
 * text of the first button whose text is one of `words`, read at each change
 * to the page and recorded where it differs from the last, so a press that
 * flicks back to an earlier word reads it twice. `stop` ends the reading.
 */
export function pressWords(words: string[]): { seen: string[]; stop: () => void } {
  const seen: string[] = [];
  const read = () => {
    const now = [...document.querySelectorAll("button")].map((b) => b.textContent ?? "").find((t) => words.includes(t));
    if (now !== undefined && now !== seen.at(-1)) seen.push(now);
  };
  const watch = new MutationObserver(read);
  watch.observe(document.body, { subtree: true, childList: true, characterData: true });
  read();
  return { seen, stop: () => watch.disconnect() };
}
