/**
 * The extended regex a `pkill`, a `pgrep` or a `killall -r` is given, as
 * JavaScript writes it (AFK-15351), for `runner-kill.ts`. The pattern is a
 * session's text run on the hub's own thread, so only one that can't
 * backtrack without limit is read, and any other comes back null.
 */

/** A POSIX class inside a bracket expression, as JavaScript spells it. */
const POSIX_CLASS: Record<string, string> = {
  alpha: "A-Za-z",
  digit: "0-9",
  alnum: "A-Za-z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: "\\s",
  blank: " \\t",
  xdigit: "0-9A-Fa-f",
};
/** GNU's escapes that JavaScript spells otherwise. */
const GNU_ESCAPE: Record<string, string> = { "\\<": "\\b", "\\>": "\\b", "\\`": "^", "\\'": "$" };

/**
 * An extended regex's tokens: an escape, a bracket expression, an operator,
 * or a plain character. An interval (`{2,9}`) isn't one, so a pattern with one
 * isn't judged: two cost the thread twice what two `.*` do.
 */
const TOKEN = /\\[wWsSbB]|\\[^A-Za-z0-9]|\[\^?\]?(?:\[:[a-z]+:\]|[^\]])*\]|[^\\[{]/g;
const QUANTIFIER = /^[*+?]$/;

/** What a shell would fill in first, a variable or a command, its `$` not escaped; or no pattern at all. */
const UNKNOWN = /^$|(?<!\\)\$[\w{(!$@*#?]|`/;

/** The longest pattern judged, and the most places in one where a match can go more than one way. */
const MAX_PATTERN = 100;
const MAX_CHOICES = 2;

/** How many places in a pattern a match can go more than one way: without limit where a group is quantified. */
function choicesIn(tokens: string[]): number {
  // A quantifier after one of these is a quantified group, a doubled
  // quantifier, or JavaScript's own syntax (`(?:`), never what procps reads.
  if (tokens.some((t, i) => QUANTIFIER.test(t) && (i === 0 || /^[()|^*+?]/.test(tokens[i - 1])))) return Infinity;
  // A group is a choice only where the pattern has branches to choose from.
  const groups = tokens.includes("|") ? tokens.filter((t) => t === "(").length : 0;
  return groups + tokens.filter((t) => QUANTIFIER.test(t)).length;
}

function jsToken(token: string): string | null {
  if (!token.startsWith("[")) return GNU_ESCAPE[token] ?? token;
  const [, not, body] = /^\[(\^?)([^]*)\]$/.exec(token)!;
  const js = body.replace(/\[:([a-z]+):\]|[\\\]]/g, (all, name?: string) => (name ? (POSIX_CLASS[name] ?? "[.") : `\\${all}`));
  // `[.` and `[=` open a collating element, which JavaScript has none of.
  return /\[[.=]/.test(js) ? null : `[${not}${js}]`;
}

/**
 * A pattern this judges: as JavaScript writes it, and what it may cost the
 * hub's thread, in points of about 4 ms at most on its first run, when V8 compiles
 * it: one for the pattern and four for each choice. Measured on first runs,
 * 90 `.` in any case took 3.9 ms (one point), and two `.*` with 85 characters
 * after them 27 (nine points). Plain words took 0.01.
 */
export interface Pattern {
  source: string;
  points: number;
}

/**
 * An extended regex read for JavaScript, or null where it isn't one this
 * judges: a shell variable or a command in it, syntax the two read
 * differently, or one that could hold the thread.
 */
export function readPattern(pattern: string): Pattern | null {
  if (pattern.length > MAX_PATTERN || UNKNOWN.test(pattern)) return null;
  const tokens = pattern.match(TOKEN) ?? [];
  const choices = choicesIn(tokens);
  const js = tokens.map(jsToken);
  const read = tokens.join("") === pattern && !js.includes(null);
  return read && choices <= MAX_CHOICES ? { source: js.join(""), points: 1 + 4 * choices } : null;
}
