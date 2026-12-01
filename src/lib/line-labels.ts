import { C4_LABEL, C4_VIEWS, readArchitecture, type C4View } from "./architecture";

/**
 * An Architecture's line labels stay short (AFK-7268, part 1 of AFK-7259's
 * plan): a line's label names what crosses in a few words, and the detail
 * goes in the element's row. A label breaks the rule where it runs past
 * `LINE_LABEL_WORDS` words, or has a colon or semicolon, a ref, a hostname,
 * a `key=value` selector or a digit. Only a line's label is read: its
 * technology argument and an element's description are free.
 *
 * A write is held only to the breaching lines it adds or whose label it
 * changes, as a Quality register is to the breaches a write adds or grows
 * (`registerShapeWorsened`, AFK-3674). A line is matched by its view, its
 * two aliases and its label together, so a line copied into another view,
 * or a second line on the same pair, is read on its own. Pure, so the
 * amendment's checks, the parked write and check_views share it.
 */

/** The most words a line's label may have. */
export const LINE_LABEL_WORDS = 8;

/** The endings that make a dotted word a hostname, where it has one dot: `api.stripe.com` has two, so is one whatever it ends in. */
const HOST_ENDINGS = new Set(["com", "net", "org", "io", "dev", "app", "ai", "co", "uk", "eu", "cloud", "local", "internal", "svc", "cluster", "sh", "me", "tech"]);

/** A dotted word of lowercase labels, `afk-pg.afk.svc`. */
const DOTTED = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** A todo's ref, on any product's prefix: `AFK-7009`. */
const REF = /\b[A-Z][A-Z0-9]*-\d+\b/;

/** A `key=value` selector. */
const SELECTOR = /[^\s=]=[^\s=]/;

/** Whether a word, stripped of the punctuation round it, is a hostname: `Node.js` and `next.js` are not. */
function isHost(word: string): boolean {
  const w = word.replace(/^[("'`[]+|[)"'`\],.;:!?]+$/g, "");
  if (!DOTTED.test(w)) return false;
  const labels = w.split(".");
  return labels.length > 2 || HOST_ENDINGS.has(labels[labels.length - 1]);
}

/** What a label breaks, in the rule's order, or nothing where it keeps to it. */
export function labelBreaks(label: string): string[] {
  const words = label.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  if (words.length > LINE_LABEL_WORDS) out.push(`${words.length} words`);
  if (/[:;]/.test(label)) out.push("a colon or semicolon");
  if (REF.test(label)) out.push("a ref");
  if (words.some(isHost)) out.push("a hostname");
  if (SELECTOR.test(label)) out.push("a key=value selector");
  if (/\d/.test(label)) out.push("a digit");
  return out;
}

/** A line whose label breaks the rule. */
export interface LabelBreach {
  view: C4View;
  from: string;
  to: string;
  label: string;
  breaks: string[];
}

/** The key a line is matched by across versions: its view, its two aliases and its label. */
function keyOf(b: Pick<LabelBreach, "view" | "from" | "to" | "label">): string {
  return JSON.stringify([b.view, b.from, b.to, b.label]);
}

/** Every line of a document whose label breaks the rule, view by view, in the order drawn. */
export function lineLabelBreaches(content: string): LabelBreach[] {
  const views = readArchitecture(content);
  const out: LabelBreach[] = [];
  for (const view of C4_VIEWS) {
    for (const rel of views.diagrams[view]?.rels ?? []) {
      const label = rel.label ?? "";
      const breaks = labelBreaks(label);
      if (breaks.length) out.push({ view, from: rel.from, to: rel.to, label, breaks });
    }
  }
  return out;
}

/**
 * The breaching lines a write adds or changes the label of: those of `after`
 * that `before` doesn't draw in the same view, between the same aliases,
 * with the same label. A first draft, with nothing before it, is held whole.
 */
export function lineLabelsWorsened(before: string | null, after: string): LabelBreach[] {
  const was = new Set(before === null ? [] : readLines(before));
  return lineLabelBreaches(after).filter((b) => !was.has(keyOf(b)));
}

/** Every line of a document by the key it is matched by. */
function readLines(content: string): string[] {
  const views = readArchitecture(content);
  return C4_VIEWS.flatMap((view) => (views.diagrams[view]?.rels ?? []).map((r) => keyOf({ view, from: r.from, to: r.to, label: r.label ?? "" })));
}

/** One breaching line as a refusal or check_views names it. */
export function breachLine(b: LabelBreach): string {
  return `${C4_LABEL[b.view]} \`${b.from}\` to \`${b.to}\`, "${b.label}" (${b.breaks.join(", ")})`;
}

/**
 * Why a write to an Architecture is refused, or null where every line it
 * adds or changes keeps the rule: each line, the rule with its ceiling, and
 * where the detail goes.
 */
export function lineLabelRefusal(before: string | null, after: string): string | null {
  const worse = lineLabelsWorsened(before, after);
  if (worse.length === 0) return null;
  return (
    `an Architecture's line labels stay short, and this write adds or changes ${worse.length === 1 ? "a line whose label breaks" : "lines whose labels break"} the rule, so nothing was written: ${worse.map(breachLine).join("; ")}. ` +
    `A line's label is a phrase of at most ${LINE_LABEL_WORDS} words naming what crosses, with no colon or semicolon, ref, hostname, key=value selector or digit; a name with a digit in it, such as S3, goes in the line's technology argument. ` +
    "The detail goes in the element's row of the table under the view, or in your Architecture reference."
  );
}
