/**
 * The words every served tool gives a session (AFK-8351): its description and
 * each parameter's, as a committed baseline holds them, so a change to any
 * sentence shows in the commit that makes it, where its Verify reads it
 * (Verification standard 1.2.14). `tool-words.test.ts` reads the catalogue
 * against `tool-words.baseline.json`.
 */

/** Abbreviations whose full stop ends no sentence. */
const NO_END = /(?:^|[^A-Za-z])(?:e\.g|i\.e|cf|vs|etc)\.$/i;

/**
 * A text as its sentences, each keeping the whitespace after it, so they join
 * back to the text exactly. A sentence ends at `.`, `!` or `?`, and any
 * closing quote, bracket, backtick or asterisk after it, where whitespace
 * follows; it need not open with a capital. "e.g." and "i.e." end none.
 */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?]["'”’)\]`*]*\s+/g)) {
    const stop = m.index! + 1;
    if (NO_END.test(text.slice(start, stop))) continue;
    out.push(text.slice(start, m.index! + m[0].length));
    start = m.index! + m[0].length;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** A tool's words: its description at `""`, and each description in its input's JSON Schema at that node's path, as sentences. */
export type Words = Record<string, string[]>;

/** Every `description` in a JSON Schema, by where it sits: `$.questions[].header`, a union's member as `|n`. */
function descriptions(schema: unknown, at: string, out: Words): void {
  if (!schema || typeof schema !== "object") return;
  const s = schema as Record<string, unknown>;
  if (typeof s.description === "string" && at !== "$") out[at] = sentences(s.description);
  if (s.properties && typeof s.properties === "object") {
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) descriptions(v, `${at}.${k}`, out);
  }
  if (s.items) descriptions(s.items, `${at}[]`, out);
  if (s.additionalProperties && typeof s.additionalProperties === "object") descriptions(s.additionalProperties, `${at}{}`, out);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const members = s[key];
    if (Array.isArray(members)) members.forEach((m, i) => descriptions(m, `${at}|${i}`, out));
  }
}

/** A tool's words, from its description and its input's JSON Schema. */
export function toolWords(description: string, input: unknown): Words {
  const out: Words = { "": sentences(description) };
  descriptions(input, "$", out);
  return out;
}

/** The baseline: by tool name, each distinct set of words with the surfaces that serve it. */
export type CatalogueWords = Record<string, { on: string[]; words: Words }[]>;

const sameWords = (a: Words, b: Words) => JSON.stringify(a) === JSON.stringify(b);

export function catalogueWords(entries: { surface: string; name: string; words: Words }[]): CatalogueWords {
  const out: CatalogueWords = {};
  for (const { surface, name, words } of entries) {
    const variants = (out[name] ??= []);
    const match = variants.find((v) => sameWords(v.words, words));
    if (match) {
      if (!match.on.includes(surface)) match.on.push(surface);
    } else variants.push({ on: [surface], words });
  }
  return Object.fromEntries(Object.keys(out).sort().map((name) => [name, out[name]]));
}

/** Where a description sits, as a line names it. */
const where = (path: string) => (path === "" ? "the description" : path);

/** What changed between two sets of words, one line per sentence removed or added, by where it sits. */
export function wordsDiff(before: Words, after: Words): string[] {
  const out: string[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
    const was = before[path] ?? [];
    const now = after[path] ?? [];
    const left = new Set(now);
    const had = new Set(was);
    const lines = [
      ...was.filter((s) => !left.has(s)).map((s) => `${where(path)}: - ${JSON.stringify(s.trimEnd())}`),
      ...now.filter((s) => !had.has(s)).map((s) => `${where(path)}: + ${JSON.stringify(s.trimEnd())}`),
    ];
    if (lines.length === 0 && JSON.stringify(was) !== JSON.stringify(now)) lines.push(`${where(path)}: the same sentences, in another order or spacing`);
    out.push(...lines);
  }
  return out;
}

/**
 * Every difference between the baseline and the catalogue now: a tool or a
 * surface gained or lost on a line of its own, and each sentence that
 * differs, by tool, the surfaces it differs on, and where it sits.
 */
export function catalogueWordsDiff(baseline: CatalogueWords, current: CatalogueWords): string[] {
  const out: string[] = [];
  const bySurface = (c: CatalogueWords, name: string) => new Map((c[name] ?? []).flatMap((v) => v.on.map((s) => [s, v.words] as const)));
  for (const name of [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort()) {
    const was = bySurface(baseline, name);
    const now = bySurface(current, name);
    const lost = [...was.keys()].filter((s) => !now.has(s));
    const gained = [...now.keys()].filter((s) => !was.has(s));
    if (lost.length) out.push(`${name} (${lost.join(", ")}): no longer served`);
    if (gained.length) out.push(`${name} (${gained.join(", ")}): newly served`);
    // The surfaces that read alike before and after, so one change on six surfaces is said once.
    const changes = new Map<string, string[]>();
    for (const [surface, words] of now) {
      const before = was.get(surface);
      if (!before) continue;
      const lines = wordsDiff(before, words);
      if (lines.length === 0) continue;
      const key = lines.join("\n");
      changes.set(key, [...(changes.get(key) ?? []), surface]);
    }
    for (const [key, surfaces] of changes) for (const line of key.split("\n")) out.push(`${name} (${surfaces.join(", ")}): ${line}`);
  }
  return out;
}
