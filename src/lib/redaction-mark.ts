/**
 * What a redacted secret reads as in a transcript (AFK-994), and how many a
 * value holds. Apart from `redaction.ts` because the browser's transcript
 * counts them too, and that module brings node's crypto with it.
 *
 * `[redacted: stripe test key …4f2a]`: what it was, and its last four
 * characters, so two placeholders can be told apart without either being
 * readable. A secret too short to spare four, or a block (a private key),
 * reads with no tail.
 */
export const PLACEHOLDER_OPEN = "[redacted: ";

export function placeholder(label: string, secret: string, withTail = true): string {
  const tail = secret.replace(/[^A-Za-z0-9]/g, "").slice(-4);
  return withTail && secret.length >= 16 && tail.length === 4 ? `${PLACEHOLDER_OPEN}${label} …${tail}]` : `${PLACEHOLDER_OPEN}${label}]`;
}

/** The placeholders in one string. */
export function placeholdersIn(text: string): number {
  let n = 0;
  for (let at = text.indexOf(PLACEHOLDER_OPEN); at !== -1; at = text.indexOf(PLACEHOLDER_OPEN, at + 1)) n++;
  return n;
}

/**
 * What each placeholder in one string says it took out, in the order each
 * kind first shows, with how many (AFK-10868): what an ask's pane names
 * under a saved output, so the person can judge whether to rotate.
 * `[redacted: Anthropic key …4f2a]` reads as one "Anthropic key".
 */
export function placeholderKinds(text: string): { kind: string; count: number }[] {
  const kinds = new Map<string, number>();
  for (let at = text.indexOf(PLACEHOLDER_OPEN); at !== -1; at = text.indexOf(PLACEHOLDER_OPEN, at + 1)) {
    const end = text.indexOf("]", at);
    if (end === -1) break;
    const kind = text.slice(at + PLACEHOLDER_OPEN.length, end).replace(/ …[A-Za-z0-9]{4}$/, "");
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  return [...kinds].map(([kind, count]) => ({ kind, count }));
}

/** The placeholders anywhere in a JSON-shaped value: every string in it, however deep. */
export function countPlaceholders(value: unknown): number {
  if (typeof value === "string") return value.length > PLACEHOLDER_OPEN.length ? placeholdersIn(value) : 0;
  if (!value || typeof value !== "object") return 0;
  let n = 0;
  if (Array.isArray(value)) for (const v of value) n += countPlaceholders(v);
  else for (const v of Object.values(value)) n += countPlaceholders(v);
  return n;
}
