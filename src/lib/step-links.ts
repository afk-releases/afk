/**
 * A device check's step, cut at its Markdown links (AFK-11897): words, and
 * `[words](address)` links. Only an http or https address is a link; one
 * with any other scheme, or none, is its words alone, so a step can never
 * carry a `javascript:` or `data:` address onto a page.
 */
export type StepPart = { text: string } | { text: string; href: string };

const LINK = /\[([^\]\n]+)\]\(([^()\s]+)\)/g;

export function stepParts(step: string): StepPart[] {
  const parts: StepPart[] = [];
  let last = 0;
  for (const m of step.matchAll(LINK)) {
    if (m.index > last) parts.push({ text: step.slice(last, m.index) });
    parts.push(webAddress(m[2]) ? { text: m[1], href: m[2] } : { text: m[1] });
    last = m.index + m[0].length;
  }
  if (last < step.length) parts.push({ text: step.slice(last) });
  return parts;
}

/** Whether an address is the web's own: http or https, and parses as a URL. */
function webAddress(href: string): boolean {
  return URL.canParse(href) && /^https?:$/.test(new URL(href).protocol);
}
