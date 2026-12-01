/**
 * A Do's opening line: the platform's assignment, which needs no composer.
 * Sent as the first prompt rather than through `sendPlatformMessage`, so it
 * is a plain string, read by the corpus and the skill check. Apart from
 * `wakes.ts`, so the transcript's fold reads it without loading every wake
 * (AFK-8853).
 */
export function doFirstPrompt(ref: string): string {
  return `Use the afk:do-todo skill to do ${ref}.`;
}

/**
 * Whether these words are a Do's opening line, in `doFirstPrompt`'s exact
 * shape: the fold reads one with no person as afk's prompt (AFK-7380), since
 * every Do opened with it unmarked until the start marked it as a wake.
 */
export function isDoFirstPrompt(text: string): boolean {
  const [head, tail] = doFirstPrompt("\u0000").split("\u0000");
  if (!text.startsWith(head) || !text.endsWith(tail)) return false;
  return /^[A-Z][A-Z0-9]*-\d+$/.test(text.slice(head.length, text.length - tail.length));
}
